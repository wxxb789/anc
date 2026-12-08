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
 */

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
const MAX_TILES = 64;
const MAX_TILE_ZOOM = 18;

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
  const mapSvg: SVGSVGElement = svg;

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

  const initialAttribute = mapSvg.getAttribute('viewBox');
  const initial = readViewBox(mapSvg);

  const status = document.createElement('p');
  status.className = 'map-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  canvas.after(status);

  const buttons: HTMLButtonElement[] = [];
  const button = (label: string, action: () => void): HTMLButtonElement => {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'map-control';
    control.textContent = label;
    control.addEventListener('click', action);
    buttons.push(control);
    return control;
  };

  const zoom = (factor: number): void => {
    const box = readViewBox(mapSvg);
    const width = clamp(box.width * factor, MIN_SPAN, MAX_SPAN);
    const height = box.height * (width / box.width);
    const centerX = box.x + box.width / 2;
    const centerY = box.y + box.height / 2;
    writeViewBox(mapSvg, { x: centerX - width / 2, y: centerY - height / 2, width, height });
    refreshTiles();
  };

  const reset = (): void => {
    if (initialAttribute !== null) mapSvg.setAttribute('viewBox', initialAttribute);
    else writeViewBox(mapSvg, { ...initial });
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

  let dragging: { pointerId: number; clientX: number; clientY: number; box: ViewBox } | undefined;

  mapSvg.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    dragging = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, box: readViewBox(mapSvg) };
    mapSvg.setPointerCapture(event.pointerId);
    mapSvg.classList.add('is-panning');
    event.preventDefault();
  });
  mapSvg.addEventListener('pointermove', (event) => {
    if (dragging === undefined || dragging.pointerId !== event.pointerId) return;
    const perPixel = dragging.box.width / Math.max(1, mapSvg.clientWidth);
    writeViewBox(mapSvg, {
      x: dragging.box.x - (event.clientX - dragging.clientX) * perPixel,
      y: dragging.box.y - (event.clientY - dragging.clientY) * perPixel,
      width: dragging.box.width,
      height: dragging.box.height,
    });
    event.preventDefault();
  });
  const endDrag = (event: PointerEvent): void => {
    if (dragging === undefined) return;
    if (mapSvg.hasPointerCapture(dragging.pointerId)) mapSvg.releasePointerCapture(dragging.pointerId);
    dragging = undefined;
    mapSvg.classList.remove('is-panning');
    refreshTiles();
    event.preventDefault();
  };
  mapSvg.addEventListener('pointerup', endDrag);
  mapSvg.addEventListener('pointercancel', endDrag);

  canvas.addEventListener('keydown', (event) => {
    const box = readViewBox(mapSvg);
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
      writeViewBox(mapSvg, box);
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

  const tileLevel = (box: ViewBox): number => {
    const worldSpan = box.width / data.scale;
    const wanted = Math.round(Math.log2(256 / Math.max(1, worldSpan / 3)));
    return clamp(wanted, 0, MAX_TILE_ZOOM);
  };

  function refreshTiles(): void {
    mapSvg?.querySelector('.map-tiles')?.remove();
    if (data.tiles === '') return;
    const box = readViewBox(mapSvg);
    let level = tileLevel(box);
    let tileWorld = 256 / 2 ** level;
    let count = () =>
      Math.ceil((box.width / data.scale) / tileWorld) + 2 + Math.ceil((box.height / data.scale) / tileWorld) * 2;
    while (level < MAX_TILE_ZOOM && count() > MAX_TILES) {
      level += 1;
      tileWorld = 256 / 2 ** level;
    }
    const tiles = Math.min(2 ** level, 2 ** 20);
    const worldLeft = data.originX + box.x / data.scale;
    const worldTop = data.originY + box.y / data.scale;
    const worldRight = worldLeft + box.width / data.scale;
    const worldBottom = worldTop + box.height / data.scale;
    const firstX = Math.floor(worldLeft / tileWorld);
    const lastX = Math.floor(worldRight / tileWorld);
    const firstY = Math.max(0, Math.floor(worldTop / tileWorld));
    const lastY = Math.min(tiles - 1, Math.floor(worldBottom / tileWorld));
    const layer = document.createElementNS('http://www.w3.org/2000/mapSvg', 'g');
    layer.setAttribute('class', 'map-tiles');
    layer.setAttribute('aria-hidden', 'true');
    for (let x = firstX; x <= lastX; x += 1) {
      for (let y = firstY; y <= lastY; y += 1) {
        const wrapped = ((x % tiles) + tiles) % tiles;
        const image = document.createElementNS('http://www.w3.org/2000/mapSvg', 'image');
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
    const background = mapSvg.querySelector('.map-background');
    if (background === null) mapSvg.prepend(layer);
    else background.after(layer);
  }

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
        : data.featureStatus.replace('{name}', name).replace('{kind}', kind);
    status.textContent = [heading, description, category].filter((part) => part !== '').join(' — ');
  };
  mapSvg.addEventListener('focusin', (event) => describe(event.target));
  svg.addEventListener('click', (event) => describe(event.target));

  refreshTiles();
}

for (const controls of document.querySelectorAll<HTMLElement>('[data-map-controls]')) {
  install(controls);
}

export {};
