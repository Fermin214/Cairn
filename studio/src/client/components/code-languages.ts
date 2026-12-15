import { LanguageDescription, LanguageSupport, StreamLanguage } from '@codemirror/language';

export const languages = [
  { name: 'C', load: () => import('@codemirror/lang-cpp').then(m => m.cpp()) },
  { name: 'C++', alias: ['cpp'], load: () => import('@codemirror/lang-cpp').then(m => m.cpp()) },
  { name: 'CSS', load: () => import('@codemirror/lang-css').then(m => m.css()) },
  { name: 'Go', load: () => import('@codemirror/lang-go').then(m => m.go()) },
  { name: 'HTML', load: () => import('@codemirror/lang-html').then(m => m.html()) },
  { name: 'Java', load: () => import('@codemirror/lang-java').then(m => m.java()) },
  { name: 'JavaScript', alias: ['js', 'node'], load: () => import('@codemirror/lang-javascript').then(m => m.javascript()) },
  { name: 'JSON', load: () => import('@codemirror/lang-json').then(m => m.json()) },
  { name: 'JSX', load: () => import('@codemirror/lang-javascript').then(m => m.javascript({ jsx: true })) },
  { name: 'Markdown', alias: ['md'], load: () => import('@codemirror/lang-markdown').then(m => m.markdown()) },
  { name: 'Python', alias: ['py'], load: () => import('@codemirror/lang-python').then(m => m.python()) },
  { name: 'Rust', alias: ['rs'], load: () => import('@codemirror/lang-rust').then(m => m.rust()) },
  { name: 'Shell', alias: ['bash', 'sh', 'zsh'], load: () => import('@codemirror/legacy-modes/mode/shell').then(m => new LanguageSupport(StreamLanguage.define(m.shell))) },
  { name: 'SQL', load: () => import('@codemirror/lang-sql').then(m => m.sql()) },
  { name: 'TSX', load: () => import('@codemirror/lang-javascript').then(m => m.javascript({ typescript: true, jsx: true })) },
  { name: 'TypeScript', alias: ['ts'], load: () => import('@codemirror/lang-javascript').then(m => m.javascript({ typescript: true })) },
  { name: 'XML', alias: ['svg'], load: () => import('@codemirror/lang-xml').then(m => m.xml()) },
  { name: 'YAML', alias: ['yml'], load: () => import('@codemirror/lang-yaml').then(m => m.yaml()) },
].map(config => LanguageDescription.of(config));
