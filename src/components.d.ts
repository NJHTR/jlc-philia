import type { DefineComponent } from 'vue';

declare module 'vue' {
  export interface GlobalComponents {
    'liquid-glass': DefineComponent<{}, {}, any>;
  }
}

export {};
