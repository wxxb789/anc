/**
 * Table reading controls, loaded only on a note page whose article carries
 * `data-table-enhance`.
 *
 * The table stays the author's semantic table. This module adds a filter, a
 * sort toggle on each header cell, and a native `<dialog>` that receives the
 * real table node — no clone, so sort order, filter state and every cell move
 * with it. A placeholder holds the table's place in the article, and closing
 * the dialog returns that same node to the same parent.
 *
 * Every label travels from the build in a `data-*` attribute, so this file
 * carries no locale table. Scripting off means none of these controls exist.
 */

export {};

const article = document.querySelector<HTMLElement>('.prose[data-table-enhance]');

interface Labels {
  readonly expand: string;
  readonly restore: string;
  readonly close: string;
  readonly dialog: string;
  readonly filterLabel: string;
  readonly filterPlaceholder: string;
  readonly sort: string;
  readonly status: string;
}

interface TableState {
  readonly wrapper: HTMLElement;
  readonly table: HTMLTableElement;
  readonly body: HTMLTableSectionElement | null;
  readonly rows: readonly HTMLTableRowElement[];
  readonly order: ReadonlyMap<HTMLTableRowElement, number>;
  readonly toolbar: HTMLDivElement;
  readonly filter: HTMLInputElement;
  readonly status: HTMLElement;
  readonly expand: HTMLButtonElement;
  placeholder?: HTMLDivElement;
}

interface DialogParts {
  readonly dialog: HTMLDialogElement;
  readonly body: HTMLDivElement;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const DECIMAL = /^[+-]?\d+(?:\.\d+)?$/;

function compareRows(a: HTMLTableRowElement, b: HTMLTableRowElement, column: number): number {
  const left = a.cells[column]?.textContent?.trim() ?? '';
  const right = b.cells[column]?.textContent?.trim() ?? '';
  const aNumber = DECIMAL.test(left) ? Number(left) : undefined;
  const bNumber = DECIMAL.test(right) ? Number(right) : undefined;
  if (aNumber !== undefined && bNumber !== undefined) return aNumber - bNumber;
  return collator.compare(left, right);
}

function readLabels(article: HTMLElement): Labels {
  const data = article.dataset;
  return {
    expand: data['tableExpand'] ?? '',
    restore: data['tableRestore'] ?? '',
    close: data['tableClose'] ?? '',
    dialog: data['tableDialogLabel'] ?? '',
    filterLabel: data['tableFilterLabel'] ?? '',
    filterPlaceholder: data['tableFilterPlaceholder'] ?? '',
    sort: data['tableSortLabel'] ?? '{column}',
    status: data['tableStatus'] ?? '{visible} / {total}',
  };
}

if (article !== null) {
  const labels = readLabels(article);
  let active: TableState | undefined;
  let parts: DialogParts | undefined;

  const restore = (): void => {
    const state = active;
    active = undefined;
    if (state === undefined) return;
    const placeholder = state.placeholder;
    if (placeholder !== undefined) {
      state.wrapper.insertBefore(state.toolbar, placeholder);
      state.wrapper.insertBefore(state.table, placeholder);
      placeholder.remove();
      state.placeholder = undefined;
    }
    state.expand.textContent = labels.expand;
    state.expand.focus();
  };

  // Created on the first expand, so a page whose tables are all header-only
  // adds no dead dialog and no print listener.
  const ensureDialog = (): DialogParts => {
    if (parts !== undefined) return parts;
    const dialog = document.createElement('dialog');
    dialog.className = 'table-dialog';
    dialog.setAttribute('aria-label', labels.dialog);
    const form = document.createElement('form');
    form.method = 'dialog';
    form.className = 'table-dialog-close';
    const close = document.createElement('button');
    close.type = 'submit';
    close.className = 'table-close';
    close.textContent = labels.close;
    form.append(close);
    const body = document.createElement('div');
    body.className = 'table-dialog-body';
    dialog.append(form, body);
    dialog.addEventListener('click', (event) => {
      // The dialog's own border, padding and scrollbar report the dialog as the
      // target too, so only the click point decides what the backdrop is.
      if (event.target !== dialog) return;
      const box = dialog.getBoundingClientRect();
      const onBackdrop =
        event.clientX < box.left ||
        event.clientX > box.right ||
        event.clientY < box.top ||
        event.clientY > box.bottom;
      if (onBackdrop) dialog.close();
    });
    dialog.addEventListener('close', restore);
    window.addEventListener('beforeprint', () => {
      if (!dialog.open) return;
      // `close` is queued, so the print snapshot needs the restore now rather
      // than when the event fires.
      dialog.close();
      restore();
    });
    document.body.append(dialog);
    parts = { dialog, body };
    return parts;
  };

  for (const wrapper of article.querySelectorAll<HTMLElement>('.table-scroll')) {
    const table = wrapper.querySelector<HTMLTableElement>(':scope > table');
    if (table === null) continue;
    const body = table.tBodies[0] ?? null;
    const rows = body === null ? [] : [...body.rows];
    // A table with no body rows has nothing to sort, filter or expand, and a
    // button that cannot change anything is a dead control; leave it plain.
    if (rows.length === 0) continue;
    const order = new Map(rows.map((row, index) => [row, index]));

    const toolbar = document.createElement('div');
    toolbar.className = 'table-toolbar';

    const filter = document.createElement('input');
    filter.type = 'search';
    filter.className = 'table-filter';
    filter.autocomplete = 'off';
    filter.placeholder = labels.filterPlaceholder;
    filter.setAttribute('aria-label', labels.filterLabel);

    const status = document.createElement('span');
    status.className = 'table-status';
    status.setAttribute('role', 'status');

    const expand = document.createElement('button');
    expand.type = 'button';
    expand.className = 'table-expand';
    expand.textContent = labels.expand;
    expand.setAttribute('aria-haspopup', 'dialog');

    toolbar.append(filter, status, expand);
    wrapper.insertBefore(toolbar, table);

    const state: TableState = {
      wrapper,
      table,
      body,
      rows,
      order,
      toolbar,
      filter,
      status,
      expand,
    };

    const updateStatus = (): void => {
      const visible = rows.filter((row) => !row.hidden).length;
      status.textContent = labels.status
        .replace('{visible}', String(visible))
        .replace('{total}', String(rows.length));
    };

    filter.addEventListener('input', () => {
      const query = filter.value.toLocaleLowerCase();
      for (const row of rows) {
        row.hidden = query !== '' && !(row.textContent ?? '').toLocaleLowerCase().includes(query);
      }
      updateStatus();
    });

    for (const [column, header] of [...(table.tHead?.rows[0]?.cells ?? [])].entries()) {
      if (header === undefined) continue;
      const text = header.textContent?.trim() ?? '';
      header.setAttribute('aria-sort', 'none');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'table-sort';
      button.append(...header.childNodes);
      button.setAttribute('aria-label', labels.sort.replace('{column}', text));
      button.addEventListener('click', () => {
        if (body === null) return;
        const current = header.getAttribute('aria-sort');
        const next =
          current === 'ascending' ? 'descending' : current === 'descending' ? 'none' : 'ascending';
        for (const other of table.tHead?.rows[0]?.cells ?? []) other.setAttribute('aria-sort', 'none');
        header.setAttribute('aria-sort', next);
        if (next === 'none') {
          body.append(...rows);
        } else {
          const sorted = [...rows].sort(
            (a, b) =>
              (next === 'descending' ? -compareRows(a, b, column) : compareRows(a, b, column)) ||
              (order.get(a) ?? 0) - (order.get(b) ?? 0),
          );
          body.append(...sorted);
        }
      });
      header.append(button);
    }

    expand.addEventListener('click', () => {
      const { dialog, body: dialogBody } = ensureDialog();
      if (dialog.open && active === state) {
        dialog.close();
        return;
      }
      if (active !== undefined || dialog.open) return;
      active = state;
      const placeholder = document.createElement('div');
      placeholder.className = 'table-stand-in';
      placeholder.setAttribute('aria-hidden', 'true');
      wrapper.insertBefore(placeholder, table);
      state.placeholder = placeholder;
      dialogBody.append(toolbar, table);
      expand.textContent = labels.restore;
      dialog.showModal();
      expand.focus();
    });

    updateStatus();
  }
}
