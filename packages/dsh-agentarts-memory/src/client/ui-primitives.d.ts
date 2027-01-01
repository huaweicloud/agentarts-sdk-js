declare module '@deepseek-ai/dsh-client-ui-primitives/client' {
  import type { ComponentType } from 'react';

  export interface MarkdownCodeLabels {
    readonly copyLabel: string;
    readonly copiedLabel: string;
  }

  export interface MarkdownLabels {
    readonly code: MarkdownCodeLabels;
    readonly footnotes: string;
  }

  export const MarkdownText: ComponentType<{
    readonly text: string;
    readonly labels: MarkdownLabels;
    readonly variant?: 'body' | 'compact';
  }>;
}
