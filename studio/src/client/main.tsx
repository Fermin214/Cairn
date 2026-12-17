import { createRoot } from 'react-dom/client';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource-variable/newsreader/opsz.css';
import '@fontsource-variable/noto-sans-sc';
import '@fontsource-variable/noto-serif-sc';
import '@fontsource/jetbrains-mono/latin-400.css';
import { App } from './App.tsx';
import './styles/studio.css';

createRoot(document.getElementById('root')!).render(<App />);
