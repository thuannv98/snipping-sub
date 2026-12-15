// typescript-eslint 8.x needs TypeScript's classic JavaScript API (<= 6.0). TypeScript 7, which this project
// uses for type checking, is the Go rewrite and does not ship that API. This hook redirects only the
// `typescript` imports made from inside typescript-eslint to `typescript-classic` (an npm alias of typescript@6.0).
// Everything else, including `tsc`, still uses TypeScript 7. Remove the hook and the alias once typescript-eslint
// supports TS 7.
import { registerHooks } from 'node:module';

const fromTsEslint = /[\\/]node_modules[\\/](?:@typescript-eslint|typescript-eslint|ts-api-utils)[\\/]/;

registerHooks({
  resolve(specifier, context, next) {
    if (
      (specifier === 'typescript' || specifier.startsWith('typescript/')) &&
      context.parentURL &&
      fromTsEslint.test(context.parentURL)
    ) {
      return next(specifier.replace(/^typescript/, 'typescript-classic'), context);
    }
    return next(specifier, context);
  },
});
