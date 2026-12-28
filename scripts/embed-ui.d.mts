// Types of embed-ui.mjs, so a test that imports it type-checks under `strict` without `allowJs`.

/** One built file: its path from dist/client, with `/` separators, and its bytes. */
export interface SourceFile {
  path: string;
  bytes: Uint8Array;
}

export declare function read(dir: string): SourceFile[];
export declare function validate(files: readonly SourceFile[]): void;
export declare function render(files: readonly SourceFile[]): string;
export declare function renderStub(): string;
export declare function check(dir: string, text: string): boolean;
export declare function ensure(path?: string, dir?: string): void;
