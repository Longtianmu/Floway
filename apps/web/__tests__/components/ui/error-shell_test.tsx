import { expect, it } from 'vitest';

import { ErrorStack } from '../../../src/components/ui/error-shell';
import { renderInApp } from '../../render';

const message = 'HTTP 503';
const heading = `Error: ${message}`;
const frame = 'ge@/src/routes/dashboard.tsx:39:24';

it.each([
  [frame, `${heading}\n${frame}`],
  [`${heading}\n    at clientLoader (/src/routes/dashboard.tsx:39:24)`, `${heading}\n    at clientLoader (/src/routes/dashboard.tsx:39:24)`],
  [`${message}\n${frame}`, `${message}\n${frame}`],
])('renders the diagnostic message exactly once alongside the supplied stack', (stack, expected) => {
  const { container } = renderInApp(<ErrorStack error={new Error(message)} stack={stack} />);
  expect(container.querySelector('pre code')?.textContent).toBe(expected);
});
