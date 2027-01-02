/**
 * Unit tests for extractCreateFileBlocks in planner-utils.mjs
 *
 * Specifically targets the boundary-crossing bug where the old regex
 * matched a ### Target: section header then lazily grabbed the FIRST
 * code block found anywhere below it — including source blocks in
 * adjacent ### sections.
 */

import { describe, it, expect } from 'vitest';
import { extractCreateFileBlocks } from '../../packages/mcp-rks/src/server/planner-utils.mjs';

describe('extractCreateFileBlocks — // CREATE FILE: directive boundary crossing', () => {
  it('does NOT extract source block via // CREATE FILE: directive when no adjacent code block', () => {
    // Exact failure pattern from a child project:
    // refine.mjs injects "// CREATE FILE: path" with no code block
    // Source block exists later in the story under a ### heading
    // Old regex scanned across the ### boundary and grabbed the source block
    const md = `
## Files to Create

// CREATE FILE: src/hooks/useDisplayActions.ts

## Code Changes

### Target: src/hooks/useDisplayActions.ts

Function signature: \`export function useDisplayActions(): DisplayActionsHook\`

### displayActions logic (source for extraction):

\`\`\`typescript
// Context: existing implementation for reference
export function useDisplayActions() {
  return { actions: [] };
}
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    // The // CREATE FILE: directive has no adjacent code block.
    // Should NOT have been populated with the source block content.
    expect(blocks.has('src/hooks/useDisplayActions.ts')).toBe(false);
  });

  it('DOES extract code block when // CREATE FILE: directive is immediately followed by a code block', () => {
    const md = `
// CREATE FILE: src/hooks/useDisplayActions.ts

\`\`\`typescript
import { useCallback } from 'react';
export function useDisplayActions() {
  return { dispatch: useCallback(() => {}, []) };
}
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    expect(blocks.has('src/hooks/useDisplayActions.ts')).toBe(true);
    expect(blocks.get('src/hooks/useDisplayActions.ts')).toContain('useCallback');
  });

  it('does NOT cross ### boundary when // CREATE FILE: directive has no adjacent code block — two files', () => {
    const md = `
## Files to Create

// CREATE FILE: src/hooks/useDisplayActions.ts
// CREATE FILE: src/hooks/useActionNumbering.ts

## Code Changes

### Target: src/hooks/useDisplayActions.ts

Signature: \`export function useDisplayActions(): DisplayActionsHook\`

### Source: useDisplayActions (existing)

\`\`\`typescript
// Context: old impl
export function useDisplayActions() { return {}; }
\`\`\`

### Target: src/hooks/useActionNumbering.ts

Signature: \`export function useActionNumbering(actions: Action[]): string[]\`

### Source: useActionNumbering (existing)

\`\`\`typescript
// Context: old numbering
export function useActionNumbering() { return []; }
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    // Neither directive has an adjacent code block — neither should be pre-extracted
    expect(blocks.has('src/hooks/useDisplayActions.ts')).toBe(false);
    expect(blocks.has('src/hooks/useActionNumbering.ts')).toBe(false);
  });
});

describe('extractCreateFileBlocks', () => {
  it('extracts code block from a standalone Target section', () => {
    const md = `
### Target: src/hooks/useDisplayActions.ts

\`\`\`typescript
export function useDisplayActions() {
  return { dispatch: () => {} };
}
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    expect(blocks.has('src/hooks/useDisplayActions.ts')).toBe(true);
    expect(blocks.get('src/hooks/useDisplayActions.ts')).toContain('useDisplayActions');
  });

  it('does NOT extract source block from adjacent section as Target content', () => {
    // This is the exact failure pattern from a child project:
    // ### Target: has only a signature (no code block)
    // ### Source Block: has a code block with // Context: lines
    // Old regex crossed the ### boundary and grabbed the source block
    const md = `
### Target: src/hooks/useDisplayActions.ts

Function signature: \`export function useDisplayActions(): DisplayActionsHook\`

### Source Block: useDisplayActions.ts (existing implementation)

\`\`\`typescript
// Context: existing code for reference
export function useDisplayActions() {
  return { actions: [] };
}
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    // Target section has no code block — should NOT be extracted
    expect(blocks.has('src/hooks/useDisplayActions.ts')).toBe(false);
  });

  it('does NOT put source block content under Target path when Target has only signature', () => {
    const md = `
### Target: src/utils/useActionNumbering.ts

Signature: \`export function useActionNumbering(actions: Action[]): string[]\`

### Source:

\`\`\`typescript
// Context: old implementation
const numbers = actions.map((_, i) => String(i + 1));
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    expect(blocks.has('src/utils/useActionNumbering.ts')).toBe(false);
  });

  it('extracts Target code block even when followed by a Source section', () => {
    const md = `
### Target: src/hooks/useDisplayActions.ts

\`\`\`typescript
import { useCallback } from 'react';
export function useDisplayActions(): DisplayActionsHook {
  const dispatch = useCallback(() => {}, []);
  return { dispatch };
}
\`\`\`

### Source Block: original file

\`\`\`typescript
// Context: old version
export function useDisplayActions() {
  return {};
}
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    expect(blocks.has('src/hooks/useDisplayActions.ts')).toBe(true);
    // Content should be from Target section, not Source
    const content = blocks.get('src/hooks/useDisplayActions.ts');
    expect(content).toContain('useCallback');
    expect(content).not.toContain('// Context:');
  });

  it('extracts multiple independent Target sections correctly', () => {
    const md = `
### Target: src/hooks/useDisplayActions.ts

\`\`\`typescript
export function useDisplayActions() { return {}; }
\`\`\`

### Target: src/hooks/useActionNumbering.ts

\`\`\`typescript
export function useActionNumbering() { return []; }
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    expect(blocks.has('src/hooks/useDisplayActions.ts')).toBe(true);
    expect(blocks.has('src/hooks/useActionNumbering.ts')).toBe(true);
    expect(blocks.get('src/hooks/useDisplayActions.ts')).toContain('useDisplayActions');
    expect(blocks.get('src/hooks/useActionNumbering.ts')).toContain('useActionNumbering');
  });

  it('ignores a Source section between two Target sections', () => {
    const md = `
### Target: src/hooks/useDisplayActions.ts

\`\`\`typescript
export function useDisplayActions() { return { a: 1 }; }
\`\`\`

### Source Block:

\`\`\`typescript
// Context: some reference
const x = 1;
\`\`\`

### Target: src/hooks/useActionNumbering.ts

\`\`\`typescript
export function useActionNumbering() { return ['1', '2']; }
\`\`\`
`;
    const blocks = extractCreateFileBlocks(md);
    expect(blocks.get('src/hooks/useDisplayActions.ts')).toContain('a: 1');
    expect(blocks.get('src/hooks/useActionNumbering.ts')).toContain("'1', '2'");
    // Source block should not appear under either target
    expect(blocks.get('src/hooks/useDisplayActions.ts')).not.toContain('Context:');
    expect(blocks.get('src/hooks/useActionNumbering.ts')).not.toContain('Context:');
  });
});

describe('extractCreateFileBlocks — own-path create directive as the first fence line', () => {
  // backlog.fix.create-block-own-directive-line-not-written. The directive and the fence are built at run time,
  // so this file never holds either literally.
  const DIRECTIVE = ['//', 'CREATE', 'FILE:'].join(' ');
  const FENCE = '`'.repeat(3);
  const P = 'src/gen/own.mjs';
  const OTHER = 'src/gen/other.mjs';
  const BODY = ['export const a = 1;', '', 'export const b = 2;'];
  const doc = (lines) => `${lines.join('\n')}\n`;

  it('AC1 drops the leading own-path directive line from a declared-create heading fence', () => {
    const md = doc(['### ' + P, '', FENCE + 'js', `${DIRECTIVE} ${P}`, ...BODY, FENCE]);
    const blocks = extractCreateFileBlocks(md, { declaredCreatePaths: [P] });
    expect(blocks.get(P)).toBe(doc(BODY));
  });

  it('AC2 drops it whichever pass bound the block', () => {
    const own = `${DIRECTIVE} ${P}`;
    const directivePass = doc(['## Files to Create', '', own, FENCE + 'js', own, ...BODY, FENCE]);
    const targetPass = doc(['### Target: ' + P, '', FENCE + 'js', own, ...BODY, FENCE]);
    const headingPass = doc(['### ' + P, '', FENCE + 'js', own, ...BODY, FENCE]);
    const got = [directivePass, targetPass, headingPass].map((md) => extractCreateFileBlocks(md).get(P));
    expect(got).toEqual([doc(BODY), doc(BODY), doc(BODY)]);
  });

  it('AC3 keeps a first-line directive naming a different path', () => {
    const md = doc(['### Target: ' + P, '', FENCE, `${DIRECTIVE} ${OTHER}`, ...BODY, FENCE]);
    expect(extractCreateFileBlocks(md).get(P)).toBe(doc([`${DIRECTIVE} ${OTHER}`, ...BODY]));
  });

  it('AC4 keeps an own-path directive on a later line', () => {
    const md = doc(['### Target: ' + P, '', FENCE, BODY[0], `${DIRECTIVE} ${P}`, BODY[2], FENCE]);
    expect(extractCreateFileBlocks(md).get(P)).toBe(doc([BODY[0], `${DIRECTIVE} ${P}`, BODY[2]]));
  });

  it('AC5 leaves a fence holding only the own-path directive unchanged', () => {
    const bare = doc(['### Target: ' + P, '', FENCE, `${DIRECTIVE} ${P}`, FENCE]);
    const trailing = doc(['### Target: ' + P, '', FENCE, `${DIRECTIVE} ${P}`, '', '', FENCE]);
    const got = [bare, trailing].map((md) => extractCreateFileBlocks(md).get(P));
    expect(got).toEqual([`${DIRECTIVE} ${P}\n`, `${DIRECTIVE} ${P}\n\n\n`]);
  });

  it('AC6 returns a fence that does not begin with the directive byte-identical', () => {
    const plain = doc(['### Target: ' + P, '', FENCE + 'js', ...BODY, FENCE]);
    const comment = doc(['### Target: ' + P, '', FENCE + 'js', '// a plain comment', ...BODY, FENCE]);
    const got = [plain, comment].map((md) => extractCreateFileBlocks(md).get(P));
    expect(got).toEqual([doc(BODY), doc(['// a plain comment', ...BODY])]);
  });
});
