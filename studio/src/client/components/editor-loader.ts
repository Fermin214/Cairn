export let editor: typeof import('./MarkdownEditor.tsx') | undefined;
let editorLoad: Promise<{ default: NonNullable<typeof editor>['MarkdownEditor'] }> | undefined;
export function preloadMarkdownEditor() {
  return editorLoad ??= import('./MarkdownEditor.tsx').then(module => {
    editor = module;
    return { default: module.MarkdownEditor };
  }, error => { editorLoad = undefined; throw error; });
}
