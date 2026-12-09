/**
 * Local SVG pan, zoom, reset and feature inspection for a build-time map.
 *
 * Loaded only when the document carries `[data-map-controls]`, so a page with
 * no map requests none of it. Every visual change is a `viewBox` attribute on
 * the existing SVG — a geometric attribute, not a style — which is what keeps
 * `style-src 'self'` and the no-`element.style` rule intact.
 *
 * The tile layer is opt-in twice: a site configures `map.tiles`, and a `map`
 * block sets `tiles: true`. When either is absent this module creates no
 * `<image>` element and requests nothing external. A tile that fails to load is
 * removed; the vector figure beneath the layer stays legible.
 *
 * A press becomes a pan only once the pointer moves past `DRAG_THRESHOLD`, so
 * an ordinary click keeps its `.map-feature` target, moves focus to it and
 * announces it; panning still follows the whole gesture once it starts.
 */

import { planTileCoverage } from '../lib/tile-grid.ts';

interface MapData {
  readonly scale: number;
  readonly originX: number;
  readonly originY: number;
  readonly tiles: string;
  readonly zoomIn: string;
  readonly zoomOut: string;
  readonly reset: string;
  readonly featureStatus: string;
}

interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const MIN_SPAN = 4;
const MAX_SPAN = 20_000;
const DRAG_THRESHOLD = 4;

function numberAttribute(dataset: DOMStringMap, name: string): number {
  const value = Number(dataset[name]);
  return Number.isFinite(value) ? value : 0;
}

function readViewBox(svg: SVGSVGElement): ViewBox {
  const box = svg.viewBox.baseVal;
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

function writeViewBox(svg: SVGSVGElement, box: ViewBox): void {
  svg.setAttribute(
    'viewBox',
    `${box.x.toFixed(2)} ${box.y.toFixed(2)} ${box.width.toFixed(2)} ${box.height.toFixed(2)}`,
  );
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function install(controls: HTMLElement): void {
  const figure = controls.closest<HTMLElement>('figure.geo-map');
  const canvas = figure?.querySelector<HTMLElement>('.map-canvas');
  const svg = canvas?.querySelector<SVGSVGElement>('svg.map-svg');
  if (!figure || !canvas || !svg) return;

  const data: MapData = {
    scale: numberAttribute(controls.dataset, 'mapScale'),
    originX: numberAttribute(controls.dataset, 'mapOriginX'),
    originY: numberAttribute(controls.dataset, 'mapOriginY'),
    tiles: controls.dataset['mapTiles'] ?? '',
    zoomIn: controls.dataset['mapZoomIn'] ?? '',
    zoomOut: controls.dataset['mapZoomOut'] ?? '',
    reset: controls.dataset['mapReset'] ?? '',
    featureStatus: controls.dataset['mapFeatureStatus'] ?? '',
  };
  if (data.scale <= 0) return;

  const initialAttribute = svg.getAttribute('viewBox');
  const initial = readViewBox(svg);

  const status = document.createElement('p');
  status.className = 'map-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  canvas.after(status);

  const button = (label: string, action: () => void): HTMLButtonElement => {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'map-control';
    control.textContent = label;
    control.addEventListener('click', action);
    return control;
  };

  const zoom = (factor: number): void => {
    const box = readViewBox(svg);
    const width = clamp(box.width * factor, MIN_SPAN, MAX_SPAN);
    const height = box.height * (width / box.width);
    const centerX = box.x + box.width / 2;
    const centerY = box.y + box.height / 2;
    writeViewBox(svg, { x: centerX - width / 2, y: centerY - height / 2, width, height });
    refreshTiles();
  };

  const reset = (): void => {
    if (initialAttribute !== null) svg.setAttribute('viewBox', initialAttribute);
    else writeViewBox(svg, { ...initial });
    refreshTiles();
  };

  const zoomIn = button(data.zoomIn, () => zoom(0.8));
  const zoomOut = button(data.zoomOut, () => zoom(1.25));
  const resetButton = button(data.reset, reset);
  zoomIn.className = 'map-control map-control-zoom-in';
  zoomOut.className = 'map-control map-control-zoom-out';
  resetButton.className = 'map-control map-control-reset';
  controls.replaceChildren(zoomIn, zoomOut, resetButton);
  controls.hidden = false;

  let drag:
    | { pointerId: number; startX: number; startY: number; box: ViewBox; active: boolean }
    | undefined;

  svg.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      box: readViewBox(svg),
      active: false,
    };
  });
  svg.addEventListener('pointermove', (event) => {
    if (drag === undefined || drag.pointerId !== event.pointerId) return;
    if (event.buttons === 0) {
      // The release happened where this page could not see it: drop the
      // pending press instead of panning on the next hover.
      if (drag.active) {
        canvas.classList.remove('is-panning');
        refreshTiles();
      }
      drag = undefined;
      return;
    }
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    if (!drag.active) {
      if (Math.hypot(deltaX, deltaY) <= DRAG_THRESHOLD) return;
      drag.active = true;
      canvas.classList.add('is-panning');
      svg.setPointerCapture(event.pointerId);
    }
    const perPixel = drag.box.width / Math.max(1, svg.clientWidth);
    writeViewBox(svg, {
      x: drag.box.x - deltaX * perPixel,
      y: drag.box.y - deltaY * perPixel,
      width: drag.box.width,
      height: drag.box.height,
    });
    event.preventDefault();
  });
  const endDrag = (event: PointerEvent): void => {
    if (drag === undefined || drag.pointerId !== event.pointerId) return;
    const active = drag.active;
    drag = undefined;
    if (!active) return;
    if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
    canvas.classList.remove('is-panning');
    refreshTiles();
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('keydown', (event) => {
    const box = readViewBox(svg);
    const step = box.width / 8;
    let changed = true;
    switch (event.key) {
      case 'ArrowLeft':
        box.x -= step;
        break;
      case 'ArrowRight':
        box.x += step;
        break;
      case 'ArrowUp':
        box.y -= step;
        break;
      case 'ArrowDown':
        box.y += step;
        break;
      case '+':
      case '=':
        zoom(0.8);
        changed = false;
        break;
      case '-':
      case '_':
        zoom(1.25);
        changed = false;
        break;
      case '0':
        reset();
        changed = false;
        break;
      default:
        return;
    }
    if (changed) {
      writeViewBox(svg, box);
      refreshTiles();
    }
    event.preventDefault();
  });

  canvas.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      zoom(event.deltaY > 0 ? 1.15 : 0.87);
    },
    { passive: false },
  );

  const refreshTiles = (): void => {
    svg.querySelector('.map-tiles')?.remove();
    if (data.tiles === '') return;
    const box = readViewBox(svg);
    const { level, tileWorld, firstX, lastX, firstY, lastY } = planTileCoverage(data, box);
    const tiles = 2 ** level;
    const layer = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    layer.setAttribute('class', 'map-tiles');
    layer.setAttribute('aria-hidden', 'true');
    for (let x = firstX; x <= lastX; x += 1) {
      for (let y = firstY; y <= lastY; y += 1) {
        const wrapped = ((x % tiles) + tiles) % tiles;
        const image = document.createElementNS('http://www.w3.org/2000/svg', 'image');
        image.setAttribute('class', 'map-tile');
        image.setAttribute(
          'href',
          data.tiles.replace('{z}', String(level)).replace('{x}', String(wrapped)).replace('{y}', String(y)),
        );
        image.setAttribute('x', String((x * tileWorld - data.originX) * data.scale));
        image.setAttribute('y', String((y * tileWorld - data.originY) * data.scale));
        image.setAttribute('width', String(tileWorld * data.scale));
        image.setAttribute('height', String(tileWorld * data.scale));
        image.setAttribute('preserveAspectRatio', 'none');
        image.addEventListener('error', () => image.remove());
        layer.append(image);
      }
    }
    const background = svg.querySelector('.map-background');
    if (background === null) svg.prepend(layer);
    else background.after(layer);
  };

  const describe = (target: EventTarget | null): void => {
    const feature = target instanceof Element ? target.closest<SVGGElement>('.map-feature') : null;
    if (feature === null) return;
    const name = feature.dataset['featureName'] ?? '';
    const kind = feature.dataset['featureGeometry'] ?? '';
    const description = feature.dataset['featureDescription'] ?? '';
    const category = feature.dataset['featureCategory'] ?? '';
    const heading =
      data.featureStatus === ''
        ? [name, kind].filter((part) => part !== '').join(' ')
        : data.featureStatus.replace(/\{name\}|\{kind\}/g, (placeholder) =>
            placeholder === '{name}' ? name : kind,
          );
    status.textContent = [heading, description, category].filter((part) => part !== '').join(' — ');
  };
  svg.addEventListener('focusin', (event) => describe(event.target));
  svg.addEventListener('click', (event) => describe(event.target));

  refreshTiles();
}

for (const controls of document.querySelectorAll<HTMLElement>('[data-map-controls]')) {
  install(controls);
}
