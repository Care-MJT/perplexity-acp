// Synthetic rendered fixtures; no private prompts/answers or browser access.
export const renderingFixtures = [
  ['ordered list', '## Steps\n\n1. Install **Node**.\n2. Run `npm test`.', 'Steps\nInstall Node.\nRun npm test.'],
  ['code language and Copy header', 'Run this:\n```python\nprint("hello")\n```\nThen inspect the result.', 'Run this:\npython\nCopy\nprint("hello")\nThen inspect the result.'],
  ['code inline Copy header', 'Run this:\n```javascript\nconsole.log(42);\n```\nThen inspect the result.', 'Run this:\njavascript Copy\nconsole.log(42);\nThen inspect the result.'],
  ['KaTeX fraction with duplicated annotation', 'The ratio is $\\frac{a}{b}$. Use it carefully.', 'The ratio is a b \\frac{a}{b} a b. Use it carefully.'],
  ['KaTeX exponent', 'Energy is $E=mc^2$. This is the relation.', 'Energy is E=mc2. This is the relation.'],
  ['Markdown image', 'Here is a diagram.\n![A descriptive alt label](https://example.org/diagram.png)\nIt explains the process.', 'Here is a diagram.\nIt explains the process.'],
  ['HTML entities', 'Salt &amp; pepper &#x2014; use &quot;both&quot;.\nA&nbsp;small &#38; useful example.', 'Salt & pepper — use "both".\nA small & useful example.'],
  ['artifact card suffix', 'Here is the brief.', 'Here is the brief.\nYC_Summary.md'],
  ['citations and link targets', 'See [the guide](https://example.org/guide?q=1) for details. [1][12]', 'See the guide for details.'],
];

