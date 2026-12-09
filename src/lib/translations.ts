/**
 * Built-in chrome strings in both public locales (`en`, `zh-CN`), resolved at
 * build time per document (never per site, never via a client-side locale table).
 *
 * Each locale ends `as const satisfies Translation`, so missing or unknown keys
 * fail `pnpm run check` (verified by `tests/translations.test.ts`).
 */

import { SCHEME_NAMES, type SchemeName, type ThemePreset } from './themes.ts';

export { SCHEME_NAMES, type SchemeName };

/** Shared `dataset` keys pairing build-time `data-*` attributes with client scripts. */
export const SCHEME_DATASET: Readonly<Record<SchemeName, string>> = {
  system: 'labelSystem',
  light: 'labelLight',
  dark: 'labelDark',
};

/** Map a `dataset` camelCase key (e.g. `messageIdle`) to its HTML `data-*` attribute name. */
export function datasetAttribute(key: string): string {
  return `data-${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

/** Announceable search dialog states (`ready` renders no sentence). */
export const MESSAGE_DATASET = {
  idle: 'messageIdle',
  loading: 'messageLoading',
  empty: 'messageEmpty',
  failed: 'messageFailed',
} as const;

/** Tag browser live-status sentences carried as build-time `data-*` attributes. */
export const TAG_BROWSE_DATASET = {
  loading: 'tagBrowseLoading',
  empty: 'tagBrowseEmpty',
  exhausted: 'tagBrowseExhausted',
  unknown: 'tagBrowseUnknown',
  failed: 'tagBrowseFailed',
} as const;

/** Environment variable passing the validated site `language` into the build. */
export const SITE_LANGUAGE_VARIABLE = 'PUBLISH_SITE_LANGUAGE';

/** Fallback site navigation language when none is configured. */
export const DEFAULT_NAV_LANGUAGE = 'en';

/**
 * Navigation-route language and fallback for notes declaring no `language`.
 * Reads `globalThis.process` so browser imports (`partLanguage`) never throw.
 */
export const NAV_LANGUAGE: string =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[
    SITE_LANGUAGE_VARIABLE
  ] || DEFAULT_NAV_LANGUAGE;

/** Complete interface chrome contract implemented by every locale. */
export interface Translation {
  // Document shell
  skipToContent: string;
  primaryNavLabel: string;
  siteMapLabel: string;
  siteSubtitle: string;
  siteDescription: string;
  publishedAt: (url: string) => string;
  feedTitle: (siteName: string) => string;
  socialCardAlt: (siteName: string) => string;

  // Navigation labels (referenced by `routes.ts`)
  navHome: string;
  navNotes: string;
  navRecent: string;
  navTags: string;
  navCollections: string;
  navGraph: string;
  navAbout: string;
  navPrivacy: string;

  // Header controls
  searchToggle: string;
  searchToggleLabel: string;
  themeSelectLabel: string;
  themePresetLabel: (preset: ThemePreset) => string;
  schemeLabel: (scheme: SchemeName) => string;
  readerToggle: string;

  // Search dialog
  searchDialogLabel: string;
  searchClose: string;
  searchFieldLabel: string;
  searchIdle: string;
  searchLoading: string;
  searchEmpty: string;
  searchFailed: string;

  // Explorer rail
  explorerHeading: string;
  explorerIndex: (collection: string) => string;
  uncollected: string;
  explorerBounded: (shown: number, total: number) => string;
  explorerExpand: string;
  explorerExpandLabel: string;

  // Note lists & pagination
  readNote: string;
  noNotesYet: string;
  noteCount: (count: number) => string;
  paginationLabel: string;
  paginationPrevious: string;
  paginationNext: string;
  paginationStatus: (page: number, pages: number) => string;

  // Home
  homeDescription: string;
  homeEyebrow: string;
  homeHeading: string;
  homeIntro: string;
  homeNotesHeading: string;
  publishedCount: (count: number) => string;

  // Recent
  recentTitle: string;
  recentDescription: string;
  recentOrderedByDate: string;
  recentOrderedBySlug: string;

  // Tag & collection indexes
  tagsTitle: string;
  tagsDescription: string;
  tagCount: (count: number) => string;
  tagsEmpty: string;
  tagBrowseHeading: string;
  tagBrowseStart: string;
  tagBrowseSelectLabel: string;
  tagBrowsePrompt: string;
  tagBrowseMore: string;
  tagBrowseLoading: string;
  tagBrowseEmpty: string;
  tagBrowseExhausted: string;
  tagBrowseUnknown: string;
  tagBrowseFailed: string;
  collectionsTitle: string;
  collectionsDescription: string;
  collectionCount: (count: number) => string;
  collectionsEmpty: string;
  collectionsNote: string;

  // Facet pages
  tagPageTitle: (tag: string) => string;
  tagPageDescription: (tag: string) => string;
  allTags: string;
  collectionPageTitle: (collection: string) => string;
  collectionPageDescription: (collection: string) => string;
  allCollections: string;

  // Note page
  breadcrumbLabel: string;
  metaPublished: string;
  metaUpdated: string;
  metaCollection: string;
  metaTags: string;
  metaAliases: string;
  tocHeading: string;
  headingAnchorLabel: (heading: string) => string;
  codeCopy: string;
  codeCopied: string;
  codeCopyFailed: string;
  footnotesHeading: string;
  footnoteBackLabel: (reference: string) => string;
  diagramCaption: (kind: string) => string;
  calloutTitle: (kind: string) => string;
  imageZoomLabel: string;
  imageZoomDialog: string;
  imageZoomClose: string;
  tableRegionLabel: (index: number) => string;
  tableExpand: string;
  tableRestore: string;
  tableClose: string;
  tableDialogLabel: string;
  tableFilterLabel: string;
  tableFilterPlaceholder: string;
  tableSortLabel: string;
  tableStatus: string;
  formulaCopy: string;
  formulaCopied: string;
  formulaCopyFailed: string;
  noteCardBacklinks: (count: number) => string;
  noteCardExternal: string;
  noteCardPrivate: string;
  outgoingHeading: string;
  outgoingEmpty: string;
  backlinksHeading: string;
  backlinksEmpty: string;
  relatedHeading: string;
  relatedDerivation: string;
  relatedNoTagPeer: string;
  relatedAlreadyListed: string;
  moreInCollection: (collection: string) => string;
  pagerPrevious: string;
  pagerNext: string;
  noteProvenance: string;
  canonicalUrlLine: (url: string) => string;

  // Graph & interactive graph explorer templates
  graphHeading: string;
  graphTitle: string;
  graphDescription: string;
  graphLocalDerivation: string;
  graphGlobalDerivation: string;
  graphFigureLabel: (nodes: number, edges: number) => string;
  graphNodeLabel: (title: string, relation: string, degree: number) => string;
  graphSubjectRelation: string;
  graphOutgoingRelation: string;
  graphIncomingRelation: string;
  graphMutualRelation: string;
  graphLinkedRelation: string;
  graphExplorerOpen: string;
  graphExplorerReset: string;
  graphExplorerRecenter: string;
  graphExplorerRecenterLabel: string;
  graphExplorerFilterLabel: string;
  graphExplorerFilterAll: string;
  graphExplorerStatusLocal: string;
  graphExplorerStatusGlobal: string;
  graphExplorerStatusFiltered: string;
  graphExplorerLoading: string;
  graphExplorerFailed: string;
  graphExplorerUnknownCenter: string;
  graphExplorerEmptyFilter: string;
  graphExplorerNodeLabel: string;
  graphExplorerNodeLabelOne: string;
  graphTableCaption: string;
  graphColumnNote: string;
  graphColumnRelation: string;
  graphColumnLinks: string;
  graphColumnLinkedTo: string;
  graphNoLinks: string;
  graphBoundedLocal: (shown: number, total: number) => string;
  graphBounded: (shown: number, total: number) => string;
  graphExpandLocal: string;
  graphExpandLocalLabel: string;
  graphExpand: string;
  graphExpandLabel: string;
  graphEmpty: string;
  graphSiteEmpty: string;
  graphInlineDerivation: string;
  graphInlineEmpty: string;

  // Maps
  mapCaption: (count: number) => string;
  mapTableCaption: string;
  mapColumnName: string;
  mapColumnGeometry: string;
  mapColumnCoordinates: string;
  mapColumnDescription: string;
  mapZoomIn: string;
  mapZoomOut: string;
  mapReset: string;
  mapFeatureStatus: string;
  mapEmpty: string;

  // 404
  notFoundTitle: string;
  notFoundDescription: string;
  notFoundBody: string;
  notFoundWhereTo: string;

  // Withheld (/private/ — reuses `notFoundWhereTo` for its exit list)
  withheldTitle: string;
  withheldDescription: string;
  withheldBody: string;
  withheldPermanence: string;
}

/** Capitalize a callout kind's own words: `warning-box` becomes `Warning box`. */
function titleCase(kind: string): string {
  return kind
    .replaceAll('-', ' ')
    .replace(/(^|\s)(\p{L})/gu, (_match, lead: string, letter: string) => lead + letter.toUpperCase());
}

const EN = {
  skipToContent: 'Skip to content',
  primaryNavLabel: 'Primary',
  siteMapLabel: 'Site map',
  siteSubtitle: 'Notes, published as a static site.',
  siteDescription: 'A collection of notes, published as static pages.',
  publishedAt: (url) => `Published at ${url}`,
  feedTitle: (siteName) => `${siteName} — all notes`,
  socialCardAlt: (siteName) => `${siteName} — a collection of notes`,

  navHome: 'Home',
  navNotes: 'Notes',
  navRecent: 'Recent',
  navTags: 'Tags',
  navCollections: 'Collections',
  navGraph: 'Graph',
  navAbout: 'About',
  navPrivacy: 'Privacy',

  searchToggle: 'Search',
  searchToggleLabel: 'Search this site (press slash)',
  themeSelectLabel: 'Theme preset',
  themePresetLabel: (preset) =>
    ({
      garden: 'Garden',
      songban: 'Songban',
      cyanotype: 'Cyanotype',
      zettel: 'Zettel',
      marginalia: 'Marginalia',
      instrument: 'Instrument',
      interchange: 'Interchange',
    })[preset],
  schemeLabel: (scheme) => `Scheme: ${scheme}`,
  readerToggle: 'Reader mode',

  searchDialogLabel: 'Search',
  searchClose: 'Close search',
  searchFieldLabel: 'Search this site',
  searchIdle: 'Type to search this site.',
  searchLoading: 'Loading the search index…',
  searchEmpty: 'No results. Try a different word.',
  searchFailed:
    'The search index could not be loaded. The rest of this page still works — press Enter to try again.',

  explorerHeading: 'Browse collections',
  explorerIndex: (collection) => `All ${collection} notes`,
  explorerBounded: (shown, total) => `Showing ${shown} of ${total}.`,
  explorerExpand: 'See every published note →',
  explorerExpandLabel: 'See every published note, including those this rail does not list',
  uncollected: 'Uncollected',

  readNote: 'Read note →',
  noNotesYet: 'No notes are published yet.',
  noteCount: (count) => `${count} ${count === 1 ? 'note' : 'notes'}`,

  paginationLabel: 'Pagination',
  paginationPrevious: 'Previous page',
  paginationNext: 'Next page',
  paginationStatus: (page, pages) => `Page ${page} of ${pages}`,

  homeDescription: 'A collection of notes, published as static pages.',
  homeEyebrow: 'NOTES',
  homeHeading: 'Notes, in the open.',
  homeIntro:
    'Written as plain Markdown and published as static pages. Notes link to each other, and every ' +
    'link that appears here leads to a note that is published.',
  homeNotesHeading: 'Notes',
  publishedCount: (count) => `${count} published`,

  recentTitle: 'Recent',
  recentDescription: 'Published notes in order of when they last changed.',
  recentOrderedByDate:
    'Ordered by when each note was last updated, most recent first. Notes with no recorded date ' +
    'follow, in alphabetical order by slug.',
  recentOrderedBySlug:
    'These notes carry no publication dates, so they are listed in alphabetical order by slug. ' +
    'This page will order by update date as soon as any note records one.',

  tagsTitle: 'Tags',
  tagsDescription: 'Every tag on a published note.',
  tagCount: (count) => `${count} ${count === 1 ? 'tag' : 'tags'}`,
  tagsEmpty: 'No published note carries a tag yet. This page lists every tag as soon as one does.',
  tagBrowseHeading: 'Browse this tag here',
  tagBrowseStart: 'Load notes from the live index',
  tagBrowseSelectLabel: 'Tag to browse',
  tagBrowsePrompt: 'Choose a tag\u2026',
  tagBrowseMore: 'Load more',
  tagBrowseLoading: 'Loading notes\u2026',
  tagBrowseEmpty: 'No published note carries this tag in the live index.',
  tagBrowseExhausted: 'All matching notes are shown.',
  tagBrowseUnknown: 'That tag is not in the live index.',
  tagBrowseFailed:
    'The live index could not be loaded. Every note is still reachable through the paginated list above.',
  collectionsTitle: 'Collections',
  collectionsDescription: 'The collections published notes are grouped into.',
  collectionCount: (count) => `${count} ${count === 1 ? 'collection' : 'collections'}`,
  collectionsEmpty:
    'No published note belongs to a collection yet, so every note lives in one flat namespace. ' +
    'This page lists each collection as soon as one does.',
  collectionsNote:
    'Collections group notes for reading. They are a property of what is published here and do ' +
    'not reflect how anything is organized elsewhere.',

  tagPageTitle: (tag) => `Tag: ${tag}`,
  tagPageDescription: (tag) => `Published notes tagged ${tag}.`,
  allTags: '← All tags',
  collectionPageTitle: (collection) => `Collection: ${collection}`,
  collectionPageDescription: (collection) => `Published notes in the ${collection} collection.`,
  allCollections: '← All collections',

  breadcrumbLabel: 'Breadcrumb',
  metaPublished: 'Published',
  metaUpdated: 'Updated',
  metaCollection: 'Collection',
  metaTags: 'Tags',
  metaAliases: 'Also known as',
  tocHeading: 'On this page',
  headingAnchorLabel: (heading) => `Link to section: ${heading}`,
  codeCopy: 'Copy code',
  codeCopied: 'Copied',
  codeCopyFailed: 'Copy failed',
  footnotesHeading: 'Footnotes',
  footnoteBackLabel: (reference) => `Back to reference ${reference}`,
  diagramCaption: (kind) => `${kind} diagram`,
  calloutTitle: (kind) => titleCase(kind),
  imageZoomLabel: 'Zoom image: {alt}',
  imageZoomDialog: 'Image viewer',
  imageZoomClose: 'Close image',
  tableRegionLabel: (index) => `Table ${index}`,
  tableExpand: 'Expand table',
  tableRestore: 'Restore table',
  tableClose: 'Close table',
  tableDialogLabel: 'Expanded table',
  tableFilterLabel: 'Filter rows',
  tableFilterPlaceholder: 'Filter rows…',
  tableSortLabel: 'Sort by {column}',
  tableStatus: '{visible} of {total} rows shown',
  formulaCopy: 'Copy TeX',
  formulaCopied: 'Copied',
  formulaCopyFailed: 'Copy failed',
  noteCardBacklinks: (count) => `${count} ${count === 1 ? 'backlink' : 'backlinks'}`,
  noteCardExternal: 'External link',
  noteCardPrivate: 'This note is not published.',
  outgoingHeading: 'Links to',
  outgoingEmpty: 'This note links to no other published note.',
  backlinksHeading: 'Linked from',
  backlinksEmpty: 'No published note links here yet.',
  relatedHeading: 'Related notes',
  relatedDerivation:
    'Suggested by shared tags, the tag grouping fewest notes first. Notes already listed above ' +
    'are excluded.',
  relatedNoTagPeer: 'No other published note shares a tag with this one.',
  relatedAlreadyListed: 'Every note sharing a tag with this one is already listed above.',
  moreInCollection: (collection) => `More in the ${collection} collection`,
  pagerPrevious: 'Previous',
  pagerNext: 'Next',
  noteProvenance:
    'Published from a note written in Markdown, and served as a static page. Links here lead only ' +
    'to notes that are published.',
  canonicalUrlLine: (url) => `Canonical URL: ${url}`,

  graphHeading: 'Nearby notes',
  graphTitle: 'Graph',
  graphDescription: 'How the published notes link to each other.',
  graphLocalDerivation:
    'Every note one link away from this one, drawn with the links between them. Laid out when the ' +
    'site was built, so it needs no scripting.',
  graphGlobalDerivation:
    'The most linked notes on the site, most connected at the centre. Laid out when the site was ' +
    'built, so it needs no scripting.',
  graphFigureLabel: (nodes, edges) =>
    `Link graph: ${nodes} ${nodes === 1 ? 'note' : 'notes'}, ${edges} ${edges === 1 ? 'link' : 'links'}`,
  graphNodeLabel: (title, relation, degree) =>
    `${title} — ${relation}, ${degree} ${degree === 1 ? 'link' : 'links'} drawn`,
  graphSubjectRelation: 'this note',
  graphOutgoingRelation: 'linked from this note',
  graphIncomingRelation: 'links to this note',
  graphMutualRelation: 'linked both ways',
  graphLinkedRelation: 'published note',
  graphExplorerOpen: 'Explore interactively',
  graphExplorerReset: 'Reset',
  graphExplorerRecenter: 'Re-center',
  graphExplorerRecenterLabel: 'Re-center on {title}',
  graphExplorerFilterLabel: 'Tag',
  graphExplorerFilterAll: 'All notes',
  graphExplorerStatusLocal: 'Live graph: {shown} of {total} neighbouring notes drawn.',
  graphExplorerStatusGlobal: 'Live graph: {shown} of {total} published notes drawn.',
  graphExplorerStatusFiltered: 'Live graph for tag {tag}: {shown} of {total} matching notes drawn.',
  graphExplorerLoading: 'Loading the live graph…',
  graphExplorerFailed: 'The live graph could not be loaded. The static figure above is complete.',
  graphExplorerUnknownCenter: 'That note is not in the live index.',
  graphExplorerEmptyFilter: 'No published note carries that tag.',
  graphExplorerNodeLabel: '{title} — {relation}, {degree} links drawn',
  graphExplorerNodeLabelOne: '{title} — {relation}, {degree} link drawn',
  graphTableCaption: 'The same notes and links, as a table',
  graphColumnNote: 'Note',
  graphColumnRelation: 'Relationship',
  graphColumnLinks: 'Links drawn',
  graphColumnLinkedTo: 'Linked to',
  graphNoLinks: 'Nothing else drawn here',
  graphBoundedLocal: (shown, total) =>
    `Drawing ${shown} of ${total} neighbouring notes, in alphabetical order. The lists above name ` +
    'every one of them.',
  graphBounded: (shown, total) => `Drawing ${shown} of ${total} notes, the most linked first.`,
  graphExpandLocal: 'See the whole graph →',
  graphExpandLocalLabel: 'See the whole graph of every published note',
  graphExpand: 'See every published note →',
  graphExpandLabel: 'See every published note, including those this graph does not draw',
  graphEmpty:
    'No published note links to this one and it links to none, so there is no neighbourhood to draw.',
  graphSiteEmpty:
    'No two published notes link to each other yet, so there is no graph to draw. This page fills ' +
    'in as more notes link to each other.',
  graphInlineDerivation: 'Drawn from the published notes and the links between them.',
  graphInlineEmpty: 'Nothing is published to draw here.',

  mapCaption: (count) => `Map of ${count} ${count === 1 ? 'feature' : 'features'}`,
  mapTableCaption: 'The same map features, as a table',
  mapColumnName: 'Name',
  mapColumnGeometry: 'Geometry',
  mapColumnCoordinates: 'Coordinates (lat, lon)',
  mapColumnDescription: 'Description',
  mapZoomIn: 'Zoom in',
  mapZoomOut: 'Zoom out',
  mapReset: 'Reset map',
  mapFeatureStatus: '{name} ({kind})',
  mapEmpty: 'This map has no features to draw.',

  notFoundTitle: 'Page not found',
  notFoundDescription: 'That page is not part of this site.',
  notFoundBody:
    'That address does not match a published page. It may have been withdrawn, moved, or never ' +
    'have existed here. Use one of the current destinations below.',
  notFoundWhereTo: 'Where to go instead',

  withheldTitle: 'Not published',
  withheldDescription: 'The note this link points at is not part of this site.',
  withheldBody:
    'A published note links here, and the note it names was not published. Its text, its title, ' +
    'and everything else about it are absent from this site — the link you followed is the only ' +
    'trace of it here, and the words in that link were written by the author of the note you came ' +
    'from.',
  withheldPermanence:
    'This is not a page that fills in later. Nothing about the excluded note is scheduled for ' +
    'publication, and this address will say the same thing whenever you return to it.',
} as const satisfies Translation;

/** Chinese titles for the callout kinds Obsidian documents, keyed by marker. */
const ZH_CALLOUT_TITLES: Readonly<Record<string, string>> = {
  note: '注意',
  tip: '提示',
  warning: '警告',
  danger: '危险',
  info: '信息',
  success: '完成',
  question: '问题',
  quote: '引用',
  example: '示例',
  abstract: '摘要',
  summary: '摘要',
  todo: '待办',
  failure: '失败',
  bug: '缺陷',
  caution: '小心',
  important: '重要',
  attention: '关注',
};

/** Simplified Chinese (measure-word counts without plurals, full-width punctuation, modifier-before-head). */
const ZH_CN = {
  skipToContent: '跳到正文',
  primaryNavLabel: '主导航',
  siteMapLabel: '站点地图',
  siteSubtitle: '笔记，以静态站点的形式发布。',
  siteDescription: '一组以静态页面形式发布的笔记。',
  publishedAt: (url) => `本页地址：${url}`,
  feedTitle: (siteName) => `${siteName} — 全部笔记`,
  socialCardAlt: (siteName) => `${siteName} — 一组笔记`,

  navHome: '首页',
  navNotes: '笔记',
  navRecent: '最近更新',
  navTags: '标签',
  navCollections: '合集',
  navGraph: '关系图',
  navAbout: '关于',
  navPrivacy: '隐私',

  searchToggle: '搜索',
  searchToggleLabel: '搜索本站（按斜杠键）',
  themeSelectLabel: '主题预设',
  themePresetLabel: (preset) =>
    ({
      garden: '林园',
      songban: '宋版',
      cyanotype: '蓝图',
      zettel: '卡片',
      marginalia: '书边',
      instrument: '仪表',
      interchange: '换乘',
    })[preset],
  schemeLabel: (scheme) => `色彩：${{ system: '跟随系统', light: '浅色', dark: '深色' }[scheme]}`,
  readerToggle: '阅读模式',

  searchDialogLabel: '搜索',
  searchClose: '关闭搜索',
  searchFieldLabel: '搜索本站',
  searchIdle: '输入内容以搜索本站。',
  searchLoading: '正在加载搜索索引…',
  searchEmpty: '没有匹配的结果，换一个词试试。',
  searchFailed: '搜索索引加载失败。本页其余内容仍可正常使用，按回车键重试。',

  explorerHeading: '浏览合集',
  explorerIndex: (collection) => `${collection} 的全部笔记`,
  explorerBounded: (shown, total) => `共 ${total} 篇，此处列出 ${shown} 篇。`,
  explorerExpand: '查看全部公开笔记 →',
  explorerExpandLabel: '查看全部公开笔记，包括本导航栏未列出的部分',
  uncollected: '未归入合集',

  readNote: '阅读全文 →',
  noNotesYet: '目前还没有公开的笔记。',
  noteCount: (count) => `${count} 篇笔记`,

  paginationLabel: '分页',
  paginationPrevious: '上一页',
  paginationNext: '下一页',
  paginationStatus: (page, pages) => `第 ${page} 页，共 ${pages} 页`,

  homeDescription: '一组以静态页面形式发布的笔记。',
  homeEyebrow: '笔记',
  homeHeading: '公开的笔记。',
  homeIntro:
    '以纯 Markdown 写成，并以静态页面发布。笔记之间相互链接，站内出现的每一个链接都指向' +
    '一篇已公开的笔记。',
  homeNotesHeading: '笔记',
  publishedCount: (count) => `已公开 ${count} 篇`,

  recentTitle: '最近更新',
  recentDescription: '按最后修改时间排列的公开笔记。',
  recentOrderedByDate:
    '按每篇笔记最后更新的时间排列，最新的在前。没有记录日期的笔记排在其后，' +
    '并按 slug 的字母顺序排列。',
  recentOrderedBySlug:
    '这些笔记没有记录发布日期，因此按 slug 的字母顺序排列。' +
    '一旦有笔记记录了日期，本页将改为按更新时间排序。',

  tagsTitle: '标签',
  tagsDescription: '公开笔记上的全部标签。',
  tagCount: (count) => `${count} 个标签`,
  tagsEmpty: '目前还没有公开笔记带有标签。一旦有笔记带上标签，本页将逐个列出。',
  tagBrowseHeading: '在此浏览这个标签',
  tagBrowseStart: '从实时索引加载笔记',
  tagBrowseSelectLabel: '要浏览的标签',
  tagBrowsePrompt: '选择一个标签\u2026',
  tagBrowseMore: '加载更多',
  tagBrowseLoading: '正在加载笔记\u2026',
  tagBrowseEmpty: '实时索引中没有公开笔记带有这个标签。',
  tagBrowseExhausted: '已显示全部匹配的笔记。',
  tagBrowseUnknown: '实时索引中没有这个标签。',
  tagBrowseFailed: '实时索引加载失败；上方分页列表仍可到达全部笔记。',
  collectionsTitle: '合集',
  collectionsDescription: '公开笔记所归入的合集。',
  collectionCount: (count) => `${count} 个合集`,
  collectionsEmpty:
    '目前还没有公开笔记归入合集，因此所有笔记都位于同一个扁平命名空间中。' +
    '一旦有笔记归入合集，本页将逐个列出。',
  collectionsNote:
    '合集用于组织阅读。它们只反映本站公开内容的归类方式，并不反映其他地方的组织方式。',

  tagPageTitle: (tag) => `标签：${tag}`,
  tagPageDescription: (tag) => `带有 ${tag} 标签的公开笔记。`,
  allTags: '← 全部标签',
  collectionPageTitle: (collection) => `合集：${collection}`,
  collectionPageDescription: (collection) => `${collection} 合集中的公开笔记。`,
  allCollections: '← 全部合集',

  breadcrumbLabel: '面包屑导航',
  metaPublished: '发布于',
  metaUpdated: '更新于',
  metaCollection: '所属合集',
  metaTags: '标签',
  metaAliases: '别名',
  tocHeading: '本页目录',
  headingAnchorLabel: (heading) => `跳转到章节：${heading}`,
  codeCopy: '复制代码',
  codeCopied: '已复制',
  codeCopyFailed: '复制失败',
  footnotesHeading: '脚注',
  footnoteBackLabel: (reference) => `返回正文引用 ${reference}`,
  diagramCaption: (kind) => `${kind} 图示`,
  calloutTitle: (kind) => ZH_CALLOUT_TITLES[kind] ?? `标注：${kind}`,
  imageZoomLabel: '放大图片：{alt}',
  imageZoomDialog: '图片查看器',
  imageZoomClose: '关闭图片',
  tableRegionLabel: (index) => `表格 ${index}`,
  tableExpand: '展开表格',
  tableRestore: '还原表格',
  tableClose: '关闭表格',
  tableDialogLabel: '已展开的表格',
  tableFilterLabel: '筛选行',
  tableFilterPlaceholder: '筛选行…',
  tableSortLabel: '按 {column} 排序',
  tableStatus: '显示 {visible} / {total} 行',
  formulaCopy: '复制 TeX',
  formulaCopied: '已复制',
  formulaCopyFailed: '复制失败',
  noteCardBacklinks: (count) => `${count} 条反向链接`,
  noteCardExternal: '外部链接',
  noteCardPrivate: '这篇笔记未发布。',
  outgoingHeading: '链出笔记',
  outgoingEmpty: '这篇笔记没有链接到其他公开笔记。',
  backlinksHeading: '链入笔记',
  backlinksEmpty: '目前还没有公开笔记链接到这里。',
  relatedHeading: '相关笔记',
  relatedDerivation: '依据共同标签推荐，标签所含笔记最少的优先。上文已列出的笔记不再重复。',
  relatedNoTagPeer: '没有其他公开笔记与这篇共享标签。',
  relatedAlreadyListed: '与这篇共享标签的笔记都已在上文列出。',
  moreInCollection: (collection) => `${collection} 合集中的更多笔记`,
  pagerPrevious: '上一篇',
  pagerNext: '下一篇',
  noteProvenance:
    '本页由一篇以 Markdown 写成的笔记发布，并以静态页面提供。页内的链接只会指向' +
    '已公开的笔记。',
  canonicalUrlLine: (url) => `规范链接：${url}`,

  graphHeading: '相邻笔记',
  graphTitle: '关系图',
  graphDescription: '公开笔记之间的链接关系。',
  graphLocalDerivation:
    '与这篇笔记相隔一条链接的全部笔记，并画出它们彼此之间的链接。' + '布局在构建站点时完成，因此无需脚本。',
  graphGlobalDerivation:
    '站内链接最多的笔记，连接越多越靠近中心。布局在构建站点时完成，因此无需脚本。',
  graphFigureLabel: (nodes, edges) => `链接关系图：${nodes} 篇笔记，${edges} 条链接`,
  graphNodeLabel: (title, relation, degree) => `${title} — ${relation}，图中有 ${degree} 条链接`,
  graphSubjectRelation: '本篇',
  graphOutgoingRelation: '本篇链接到它',
  graphIncomingRelation: '它链接到本篇',
  graphMutualRelation: '互相链接',
  graphLinkedRelation: '公开笔记',
  graphExplorerOpen: '交互探索',
  graphExplorerReset: '重置',
  graphExplorerRecenter: '以此为中心',
  graphExplorerRecenterLabel: '{title}，以此为中心',
  graphExplorerFilterLabel: '标签',
  graphExplorerFilterAll: '全部笔记',
  graphExplorerStatusLocal: '实时图：已画出 {total} 篇相邻笔记中的 {shown} 篇。',
  graphExplorerStatusGlobal: '实时图：已画出 {total} 篇公开笔记中的 {shown} 篇。',
  graphExplorerStatusFiltered: '标签 {tag} 的实时图：已画出 {total} 篇匹配笔记中的 {shown} 篇。',
  graphExplorerLoading: '正在加载实时图…',
  graphExplorerFailed: '实时图加载失败；上方静态图仍然完整。',
  graphExplorerUnknownCenter: '实时索引中没有这篇笔记。',
  graphExplorerEmptyFilter: '没有公开笔记带有这个标签。',
  graphExplorerNodeLabel: '{title} — {relation}，已绘制 {degree} 条连线',
  graphExplorerNodeLabelOne: '{title} — {relation}，已绘制 {degree} 条连线',
  graphTableCaption: '同样的笔记与链接，以表格呈现',
  graphColumnNote: '笔记',
  graphColumnRelation: '关系',
  graphColumnLinks: '图中链接数',
  graphColumnLinkedTo: '链接到',
  graphNoLinks: '图中没有与它相连的笔记',
  graphBoundedLocal: (shown, total) =>
    `共有 ${total} 篇相邻笔记，此处按字母顺序画出其中 ${shown} 篇。上文的列表已列出全部。`,
  graphBounded: (shown, total) => `共 ${total} 篇笔记，此处画出链接最多的 ${shown} 篇。`,
  graphExpandLocal: '查看整站关系图 →',
  graphExpandLocalLabel: '查看整站关系图，包含全部公开笔记',
  graphExpand: '查看全部公开笔记 →',
  graphExpandLabel: '查看全部公开笔记，包括本图未画出的部分',
  graphEmpty: '没有公开笔记链接到这篇，这篇也没有链接到其他笔记，因此没有可绘制的相邻关系。',
  graphSiteEmpty: '目前还没有两篇公开笔记互相链接，因此没有可绘制的关系图。随着笔记之间的链接增多，本页会逐步充实。',
  graphInlineDerivation: '依据公开笔记及其相互链接绘制。',
  graphInlineEmpty: '这里没有可绘制的公开笔记。',

  mapCaption: (count) => `含 ${count} 个要素的地图`,
  mapTableCaption: '同一批地图要素的表格',
  mapColumnName: '名称',
  mapColumnGeometry: '几何类型',
  mapColumnCoordinates: '坐标（纬度，经度）',
  mapColumnDescription: '说明',
  mapZoomIn: '放大',
  mapZoomOut: '缩小',
  mapReset: '重置地图',
  mapFeatureStatus: '要素 {name}（{kind}）',
  mapEmpty: '这张地图没有可绘制的要素。',

  notFoundTitle: '页面未找到',
  notFoundDescription: '该页面不属于本站。',
  notFoundBody: '该地址不对应任何已公开的页面。它可能已被撤回、迁移，或从未存在于此。请从下方选择当前可用的页面。',
  notFoundWhereTo: '可以去这些地方',

  withheldTitle: '未公开',
  withheldDescription: '此链接指向的笔记不属于本站。',
  withheldBody:
    '一篇已公开的笔记链接到了这里，而它所指向的那篇笔记并未公开。它的正文、标题以及其余内容' +
    '都不在本站之中 — 你刚才点击的那个链接是它在此处留下的唯一痕迹，而链接里的文字出自你' +
    '来时那篇笔记的作者之手。',
  withheldPermanence:
    '本页不会在日后补上内容。那篇未公开的笔记没有任何发布安排，无论何时回到这个地址，' +
    '它都会是同样的说明。',
} as const satisfies Translation;

/** Narrowed navigation-label keys referenced by `routes.ts`. */
export type NavLabelKey = Extract<keyof Translation, `nav${string}`>;

/**
 * Exact-tag and primary-subtag lookup table.
 * Both `zh` and `zho` (ISO 639-2/T) resolve to `ZH_CN` so `zh-TW`/`zh-Hans-CN`/`zho`
 * do not fall through to English.
 */
const LOCALES: Readonly<Record<string, Translation>> = {
  en: EN,
  'zh-cn': ZH_CN,
  zh: ZH_CN,
  zho: ZH_CN,
};

/** Resolve chrome for one document (exact lowercased BCP 47 tag, then primary subtag, else `EN`). */
export function translate(language: string | undefined): Translation {
  const tag = (language ?? NAV_LANGUAGE).toLowerCase();
  return LOCALES[tag] ?? LOCALES[tag.split('-')[0]!] ?? EN;
}

/** Return `lang` attribute for a listed title only when its effective language differs from `pageLanguage`. */
export function partLanguage(
  entryLanguage: string | undefined,
  pageLanguage: string,
): string | undefined {
  const own = entryLanguage ?? NAV_LANGUAGE;
  return own.toLowerCase() === pageLanguage.toLowerCase() ? undefined : own;
}
