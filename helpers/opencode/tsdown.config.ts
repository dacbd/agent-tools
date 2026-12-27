import { defineConfig } from 'tsdown';

/**
 * Unlike the other packages, this one includes what it uses of its siblings. That way it can be
 * installed from Git by itself, where `workspace:` does not lead anywhere.
 */
export default defineConfig({
  entry: 'src/index.ts',
  tsconfig: 'tsconfig.build.json',
  dts: true,
  fixedExtension: false,
  // The siblings use these for tools, which the helpers have none of. Anything else is a mistake.
  deps: { neverBundle: ['ai', 'zod'], onlyBundle: [] },
  treeshake: { moduleSideEffects: false },
});
