import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type {
  CatalogSnapshot,
  CitationStyle,
  SearchMode,
  SessionRecord,
  ThinkingMode,
} from '../types/protocol.js';

export function buildConfigOptions(
  session: Pick<SessionRecord, 'modelId' | 'thinking' | 'searchMode' | 'citations'>,
  catalog: CatalogSnapshot,
): SessionConfigOption[] {
  const models = catalog.models.length > 0 ? catalog.models : [
    {
      id: 'auto',
      label: 'Best (Perplexity Auto)',
      thinking: {
        toggleable: false,
        defaultOn: false,
        basePreference: null,
        reasoningPreference: null,
      },
    },
  ];

  const activeModel = resolveCatalogModel(models, session.modelId) || models[0]!;
  const anyToggleable = models.some((m) => m.thinking.toggleable);
  const thinkingOption: SessionConfigOption = anyToggleable
    ? {
        id: 'thinking',
        name: 'Thinking',
        description: 'Toggle reasoning / thinking variant for supported Perplexity models',
        category: 'thought_level',
        type: 'select',
        currentValue:
          session.thinking === 'on' || session.thinking === 'off'
            ? session.thinking
            : activeModel.thinking.defaultOn
              ? 'on'
              : 'off',
        options: [
          { value: 'on', name: 'On', description: 'Use reasoning / thinking model variant when supported' },
          { value: 'off', name: 'Off', description: 'Use faster standard model variant when supported' },
        ],
      }
    : {
        id: 'thinking',
        name: 'Thinking',
        description: 'Thinking mode is managed automatically by Perplexity for this account',
        category: 'thought_level',
        type: 'select',
        currentValue: 'auto',
        options: [
          { value: 'auto', name: 'Auto', description: 'Thinking set by Perplexity' },
        ],
      };

  const searchMode: SearchMode = session.searchMode === 'deep_research' ? 'deep_research' : 'search';
  const citations: CitationStyle =
    session.citations === 'footer' || session.citations === 'off' ? session.citations : 'inline';

  return [
    {
      id: 'model',
      name: 'Model',
      description: 'Live model discovered from your signed-in Perplexity subscription',
      category: 'model',
      type: 'select',
      currentValue: activeModel.id,
      options: models.map((m) => ({
        value: m.id,
        name: m.label,
        description: m.description ?? null,
      })),
    },
    thinkingOption,
    {
      id: 'search_mode',
      name: 'Mode',
      description: 'Perplexity web search mode',
      category: 'mode',
      type: 'select',
      currentValue: searchMode,
      options: [
        { value: 'search', name: 'Search', description: 'Fast web-grounded Perplexity Search' },
        {
          value: 'deep_research',
          name: 'Deep Research',
          description: 'Multi-step Perplexity Deep Research (longer turn time)',
        },
      ],
    },
    {
      id: 'citations',
      name: 'Citations',
      description: 'How Perplexity web sources are rendered in Markdown replies',
      category: 'other',
      type: 'select',
      currentValue: citations,
      options: [
        { value: 'inline', name: 'Inline links + Sources', description: 'Clickable [1] links and Sources list' },
        { value: 'footer', name: 'Sources footer', description: 'Keep [1] markers and append Sources list' },
        { value: 'off', name: 'Off', description: 'Raw Markdown only without Sources footer' },
      ],
    },
  ];
}

export interface AcpModelInfo {
  modelId: string;
  name: string;
  description?: string | null;
  _meta?: Record<string, unknown>;
}

export interface AcpModelState {
  currentModelId: string;
  availableModels: AcpModelInfo[];
}

/**
 * Builds ACP `SessionModelState` with per-model reasoning-effort metadata so
 * ACP hosts (such as T3 Code 0.1.11+) that scope `thought_level` options
 * per-model expose Thinking On/Off across every toggleable Perplexity model
 * from a single initial probe.
 */
export function buildModelState(
  session: Pick<SessionRecord, 'modelId' | 'thinking'>,
  catalog: CatalogSnapshot,
): AcpModelState {
  const models = catalog.models.length > 0 ? catalog.models : [
    {
      id: 'auto',
      label: 'Best (Perplexity Auto)',
      thinking: {
        toggleable: false,
        defaultOn: false,
        basePreference: null,
        reasoningPreference: null,
      },
    },
  ];
  const activeModel = resolveCatalogModel(models, session.modelId) || models[0]!;
  return {
    currentModelId: activeModel.id,
    availableModels: models.map((m) => ({
      modelId: m.id,
      name: m.label,
      description: m.description ?? null,
      _meta: m.thinking.toggleable
        ? {
            supportsReasoningEffort: true,
            reasoningEffort:
              m.id === activeModel.id && (session.thinking === 'on' || session.thinking === 'off')
                ? session.thinking
                : m.thinking.defaultOn
                  ? 'on'
                  : 'off',
            reasoningEfforts: [
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' },
            ],
          }
        : {
            supportsReasoningEffort: false,
          },
    })),
  };
}

export function normalizeThinkingForModel(
  requested: ThinkingMode,
  catalog: CatalogSnapshot,
  modelId: string,
): ThinkingMode {
  const model = resolveCatalogModel(catalog.models, modelId);
  if (!model || !model.thinking.toggleable) {
    return 'auto';
  }
  if (requested === 'on' || requested === 'off') {
    return requested;
  }
  return model.thinking.defaultOn ? 'on' : 'off';
}

function slugifyModelKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Dynamically resolves a requested model identifier against the live catalog.
 * Supports:
 *  - v2.0.0 canonical backend preference IDs (`claude55sonnet`, `pplx_pro`, ...)
 *  - v0.8.0 label-derived slugs (`claude_sonnet_5_5`, `gpt_6_2_sol`, `best`, ...)
 *  - `default` / `auto` / `best` aliases for the default auto-routed model
 */
export function resolveCatalogModel(
  models: CatalogSnapshot['models'],
  rawModelId: string,
): CatalogSnapshot['models'][number] | undefined {
  if (!rawModelId || models.length === 0) return undefined;

  const exact = models.find((m) => m.id === rawModelId);
  if (exact) return exact;

  const byPref = models.find(
    (m) => m.thinking.basePreference === rawModelId || m.thinking.reasoningPreference === rawModelId,
  );
  if (byPref) return byPref;

  const slug = slugifyModelKey(rawModelId);
  if (!slug) return undefined;

  const byLabelSlug = models.find((m) => slugifyModelKey(m.label) === slug);
  if (byLabelSlug) return byLabelSlug;

  const compact = slug.replace(/_/g, '');
  const byCompact = models.find(
    (m) =>
      m.id.replace(/[^a-z0-9]/gi, '').toLowerCase() === compact ||
      m.label.replace(/[^a-z0-9]/gi, '').toLowerCase() === compact,
  );
  if (byCompact) return byCompact;

  if (slug === 'best' || slug === 'auto' || slug === 'default') {
    return (
      models.find(
        (m) =>
          m.id === 'auto' ||
          m.id === 'pplx_pro' ||
          slugifyModelKey(m.label).startsWith('best'),
      ) ?? models[0]
    );
  }

  return undefined;
}

