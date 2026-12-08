/**
 * Copy the TeX source of a formula card, loaded only on a note page whose
 * article carries `data-formula-copy`.
 *
 * The button is inserted here, so scripting off leaves the rendered MathML and
 * no dead control. The source travels on the figure's own `data-formula-tex`
 * attribute, which Pagefind does not index.
 */

export {};

const article = document.querySelector<HTMLElement>('.prose[data-formula-copy]');

if (article !== null) {
  const idle = article.dataset['formulaCopy'] ?? '';
  const copied = article.dataset['formulaCopied'] ?? '';
  const failed = article.dataset['formulaCopyFailed'] ?? '';

  if (typeof navigator.clipboard?.writeText === 'function') {
    for (const card of article.querySelectorAll<HTMLElement>('.formula-card[data-formula-tex]')) {
      const tex = card.dataset['formulaTex'];
      if (tex === undefined || card.querySelector('.formula-copy') !== null) continue;

      const actions = document.createElement('div');
      actions.className = 'formula-card-actions';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'formula-copy';
      button.textContent = idle;
      const status = document.createElement('span');
      status.className = 'sr-only';
      status.setAttribute('role', 'status');
      actions.append(button, status);

      const header = card.querySelector('.formula-card-header');
      if (header !== null) header.after(actions);
      else card.prepend(actions);

      let resetTimer: number | undefined;
      button.addEventListener('click', async () => {
        if (resetTimer !== undefined) window.clearTimeout(resetTimer);
        button.disabled = true;
        try {
          await navigator.clipboard.writeText(tex);
          button.textContent = copied;
          status.textContent = copied;
        } catch {
          button.textContent = failed;
          status.textContent = failed;
        } finally {
          button.disabled = false;
          resetTimer = window.setTimeout(() => {
            button.textContent = idle;
            status.textContent = '';
            resetTimer = undefined;
          }, 1600);
        }
      });
    }
  }
}
