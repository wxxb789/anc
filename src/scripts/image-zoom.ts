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

if (article !== null) {
  const labels = article.dataset;
  const dialogLabel = labels['imageZoomDialog'] ?? '';
  const closeLabel = labels['imageZoomClose'] ?? '';
  const zoomLabel = labels['imageZoomLabel'] ?? '{alt}';

  let viewer: HTMLDialogElement | undefined;
  let viewerImage: HTMLImageElement | undefined;
  let viewerCaption: HTMLParagraphElement | undefined;
  let closeButton: HTMLButtonElement | undefined;
  let returnFocus: HTMLImageElement | undefined;

  function ensureViewer(): boolean {
    if (viewer !== undefined) return true;
    const dialog = document.createElement('dialog');
    dialog.className = 'image-zoom-dialog';
    dialog.setAttribute('aria-label', dialogLabel);

    const form = document.createElement('form');
    form.method = 'dialog';
    form.className = 'image-zoom-close-form';
    closeButton = document.createElement('button');
    closeButton.className = 'image-zoom-close';
    closeButton.textContent = closeLabel;
    form.append(closeButton);

    const image = document.createElement('img');
    image.className = 'image-zoom-image';
    const caption = document.createElement('p');
    caption.className = 'image-zoom-caption';

    dialog.append(form, image, caption);
    document.body.append(dialog);

    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => {
      const trigger = returnFocus;
      returnFocus = undefined;
      image.removeAttribute('src');
      image.alt = '';
      caption.textContent = '';
      trigger?.focus();
    });

    viewer = dialog;
    viewerImage = image;
    viewerCaption = caption;
    return true;
  }

  function openViewer(trigger: HTMLImageElement): void {
    if (!ensureViewer() || viewer === undefined || viewerImage === undefined || viewerCaption === undefined) {
      return;
    }
    if (viewer.open) return;
    const caption = trigger.closest('figure')?.querySelector('figcaption')?.textContent?.trim();
    returnFocus = trigger;
    viewerImage.src = trigger.currentSrc || trigger.src;
    viewerImage.alt = trigger.alt;
    viewerCaption.textContent = caption !== undefined && caption !== '' ? caption : trigger.alt;
    viewer.showModal();
    closeButton?.focus();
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
    if (viewer?.open === true) viewer.close();
  });
}
