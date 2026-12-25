import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { App } from '../src/ui/App';

describe('guided comparison on first visit', () => {
  it('shows the model fit separately from an explicitly selected order', () => {
    const html = renderToStaticMarkup(createElement(App));
    expect(html).toContain('Best modeled option');
    expect(html).toContain('Select an order to view its steps');
    expect(html).not.toContain('guided-option-selected');
    expect(html).not.toContain('guided-sequence-head');
  });
});
