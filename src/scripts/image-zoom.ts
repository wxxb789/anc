/**
 * Full-size image viewing in a native `<dialog>`, loaded only on a note page
 * whose article carries `data-image-zoom`.
 *
 * The build decides whether a page has a standalone, described image; this
 * module applies the same rule to the real DOM and turns each match into a
 * button. A page with no eligible image requests none of this file. The dialog
 * is created here rather than rendered, so scripting off means no dead control
 * and the ordinary `<img>` is all a reader meets.
 */

export {};

const article = document.querySelector<HTMLElement>('.prose[data-image-zoom]');

/** Standalone means the image is the block's only content, captions aside. */
function eligible(image: HTMLImageElement): boolean {
  if (!image.alt.trim() || !image.getAttribute('src')) return false;
  if (image.closest('a') !== null) return false;
  const parent = image.parentElement;
  if (parent === null) return false;
  if (parent.tagName === 'FIGURE') {
    if (!parent.classList.contains('image-figure')) return false;
  } else if (parent.tagName !== 'P' && parent.tagName !== 'LI') {
    return false;
  }

  let images = 0;
  for (const node of parent.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.textContent ?? '').trim() !== '') return false;
      continue;
    }
    if (node === image) {
      images += 1;
      continue;
    }
    if (node.nodeType === Node.ELEMENT_NODE && (node as Element).tagName === 'FIGCAPTION') continue;
    return false;
  }
  return images === 1;
}

interface Viewer {
  readonly dialog: HTMLDialogElement;
  readonly image: HTMLImageElement;
  readonly caption: HTMLParagraphElement;
  readonly close: HTMLButtonElement;
}

if (article !== null) {
  const labels = article.dataset;
  const dialogLabel = labels['imageZoomDialog'] ?? '';
  const closeLabel = labels['imageZoomClose'] ?? '';
  const zoomLabel = labels['imageZoomLabel'] ?? '{alt}';

  let viewer: Viewer | undefined;
  let returnFocus: HTMLImageElement | undefined;

  function createViewer(): Viewer {
    const dialog = document.createElement('dialog');
    dialog.className = 'image-zoom-dialog';
    dialog.setAttribute('aria-label', dialogLabel);

    const form = document.createElement('form');
    form.method = 'dialog';
    form.className = 'image-zoom-close-form';
    const close = document.createElement('button');
    close.className = 'image-zoom-close';
    close.textContent = closeLabel;
    form.append(close);

    const image = document.createElement('img');
    image.className = 'image-zoom-image';
    const caption = document.createElement('p');
    caption.className = 'image-zoom-caption';

    dialog.append(form, image, caption);
    document.body.append(dialog);

    dialog.addEventListener('click', (event) => {
      // A click on the dialog element is either the backdrop (outside its box)
      // or the dialog's own padding; only the backdrop dismisses, so the click
      // point decides rather than the target.
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      const onBackdrop =
        event.clientX < box.left ||
        event.clientX > box.right ||
        event.clientY < box.top ||
        event.clientY > box.bottom;
      if (onBackdrop) dialog.close();
    });
    dialog.addEventListener('close', () => {
      const trigger = returnFocus;
      returnFocus = undefined;
      image.removeAttribute('src');
      image.alt = '';
      caption.textContent = '';
      trigger?.focus();
    });

    return { dialog, image, caption, close };
  }

  function openViewer(trigger: HTMLImageElement): void {
    const current = (viewer ??= createViewer());
    if (current.dialog.open) return;
    const caption = trigger.closest('figure')?.querySelector('figcaption')?.textContent?.trim();
    returnFocus = trigger;
    current.image.src = trigger.currentSrc || trigger.src;
    current.image.alt = trigger.alt;
    current.caption.textContent = caption !== undefined && caption !== '' ? caption : trigger.alt;
    current.dialog.showModal();
    current.close.focus();
  }

  for (const image of article.querySelectorAll<HTMLImageElement>('img')) {
    if (!eligible(image)) continue;
    image.dataset['zoomable'] = '';
    image.tabIndex = 0;
    image.setAttribute('role', 'button');
    image.setAttribute('aria-haspopup', 'dialog');
    image.setAttribute('aria-label', zoomLabel.replace('{alt}', image.alt));
  }

  const triggerFrom = (event: Event): HTMLImageElement | undefined => {
    const target = event.target;
    if (!(target instanceof Element)) return undefined;
    const image = target.closest<HTMLImageElement>('img[data-zoomable]');
    return image !== null && article.contains(image) ? image : undefined;
  };

  article.addEventListener('click', (event) => {
    const image = triggerFrom(event);
    if (image !== undefined) openViewer(image);
  });

  article.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const image = triggerFrom(event);
    if (image === undefined) return;
    event.preventDefault();
    openViewer(image);
  });

  window.addEventListener('beforeprint', () => {
    if (viewer?.dialog.open === true) viewer.dialog.close();
  });
}
