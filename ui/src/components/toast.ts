import { wbIcon } from '../icons';
import { el, setSvg } from '../utils';

export type ToastKind = 'info' | 'success' | 'warn' | 'error';

export class ToastManager {
  readonly element: HTMLElement;

  constructor(host: HTMLElement) {
    this.element = el('div', 'wb-toast-stack');
    this.element.setAttribute('aria-live', 'polite');
    host.append(this.element);
  }

  show(message: string, kind: ToastKind = 'info', durationMs = 3400): void {
    while (this.element.children.length >= 3) {
      this.element.firstElementChild?.remove();
    }
    const item = el('div', `wb-toast wb-toast-${kind}`);
    const ico = el('span', 'wb-toast-ico');
    setSvg(
      ico,
      wbIcon(
        kind === 'error' ? 'alertCircle' : kind === 'success' ? 'checkCircle' : 'sparkles',
        15,
      ),
    );
    const txt = el('span', 'wb-toast-text', message);
    txt.title = message;
    const close = el('button', 'wb-toast-close');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    setSvg(close, wbIcon('x', 13));
    let timer: number | null = null;
    const dismiss = () => {
      if (timer !== null) window.clearTimeout(timer);
      item.classList.add('wb-toast-out');
      window.setTimeout(() => item.remove(), 160);
    };
    close.addEventListener('click', dismiss);
    item.append(ico, txt, close);
    this.element.append(item);
    if (durationMs > 0) {
      timer = window.setTimeout(dismiss, durationMs);
    }
  }

  destroy(): void {
    this.element.remove();
  }
}
