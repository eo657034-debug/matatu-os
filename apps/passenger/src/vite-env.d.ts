/// <reference types="vite/client" />
interface ImportMetaEnv { readonly VITE_API_URL?: string; readonly VITE_SACCO_ID?: string; }
interface ImportMeta { readonly env: ImportMetaEnv; }
