import 'i18next';
import type { resources, DEFAULT_NAMESPACE } from './resources';

// Typed keys: `t('unknown.key')` fails `tsc`.
declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: typeof DEFAULT_NAMESPACE;
    resources: (typeof resources)['fr'];
  }
}
