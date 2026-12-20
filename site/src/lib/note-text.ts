class NoteText extends HTMLElement {
  private resize?: () => void;

  constructor() {
    super();
    this.addEventListener('focusin', event => {
      const text = this.querySelector<HTMLElement>('.note-text-clamped');
      const target = event.target;
      if (!text || !(target instanceof HTMLElement) || !text.contains(target)) return;
      if (text.scrollTop || target.getBoundingClientRect().bottom > text.getBoundingClientRect().bottom) {
        this.querySelector<HTMLButtonElement>('.note-expand-btn')?.click();
        target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      }
    });
  }

  connectedCallback() {
    const entry = this.closest<HTMLElement>('.note-entry');
    const text = this.querySelector<HTMLElement>('.note-markdown');
    const button = this.querySelector<HTMLButtonElement>('.note-expand-btn');
    if (!entry || !text || !button) return;
    const update = () => {
      const styles = getComputedStyle(text);
      const clampLines = Number.parseFloat(styles.getPropertyValue('--note-clamp-lines')) || 16;
      const lineHeight = Number.parseFloat(styles.lineHeight) || text.scrollHeight / clampLines;
      const long = text.scrollHeight > (clampLines + 4) * lineHeight;
      button.hidden = !long;
      text.classList.toggle('note-text-clamped', long && button.getAttribute('aria-expanded') !== 'true');
      this.dataset.ready = '';
    };
    button.onclick = () => {
      const expanded = button.getAttribute('aria-expanded') !== 'true';
      button.setAttribute('aria-expanded', String(expanded));
      button.textContent = expanded ? button.dataset.collapse! : button.dataset.expand!;
      update();
      text.scrollTop = 0;
      if (!expanded && entry.getBoundingClientRect().top < 0) {
        entry.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
      }
    };
    this.resize = update;
    window.addEventListener('resize', update);
    document.addEventListener('cairn:after-swap', update);
  }

  disconnectedCallback() {
    if (this.resize) {
      window.removeEventListener('resize', this.resize);
      document.removeEventListener('cairn:after-swap', this.resize);
    }
  }
}

export function defineNoteText() {
  if (!customElements.get('note-text')) customElements.define('note-text', NoteText);
}
