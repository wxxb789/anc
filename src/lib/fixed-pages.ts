/**
 * The two shipped prose routes, in the two languages this site speaks.
 *
 * `/about/` and `/privacy/` are documents rather than chrome: their sentences
 * are not interface labels and no `Translation` key describes them. They used
 * to be English-only and hardcoded `lang="en"` even when the site was built as
 * `language: zh-CN`, so a Chinese reader met Chinese navigation around English
 * boilerplate and could not replace the pages (`RESERVED_SLUGS` forbids
 * `about.md` and `privacy.md`).
 *
 * Keeping the prose here rather than as two branches inside each `.astro` file
 * is what makes the localization *testable*: a gate can compare the two
 * locales' block counts and assert that the chosen language is the configured
 * one, without parsing JSX. The page still owns layout; this module owns only
 * the words.
 *
 * **Every claim is a property the generator keeps.** These paragraphs are not
 * translated loosely: the Chinese states the same publication boundary,
 * no-analytics guarantee, same-origin script posture, remote-image exception,
 * search locality, and withheld-link behavior as the English. If the product
 * changes one, both change together — the acceptance gate in
 * `tests/translations.test.ts` fails on a locale whose block shape diverges.
 */

/** One run of prose: plain text or one link. */
export type ProsePart = string | { readonly href: string; readonly label: string };

/** One heading or paragraph. */
export interface ProseBlock {
  readonly kind: 'h2' | 'p';
  readonly parts: readonly ProsePart[];
}

/** A complete fixed route. */
export interface FixedPageProse {
  readonly title: string;
  readonly description: string;
  readonly heading: string;
  readonly blocks: readonly ProseBlock[];
}

const ABOUT_EN: FixedPageProse = {
  title: 'About',
  description: 'What this site is, and how its pages came to be here.',
  heading: 'About',
  blocks: [
    {
      kind: 'p',
      parts: [
        '{site} is a reading site. Each page is a note written in Markdown and published as a static page, generated ahead of time rather than assembled when you ask for it.',
      ],
    },
    { kind: 'h2', parts: ['How pages get here'] },
    {
      kind: 'p',
      parts: [
        'The site is built from a set of notes written in Markdown. Publication is the default: a note becomes a page unless it was explicitly excluded, and the person who runs the build chooses what to exclude by listing patterns in a configuration file, or by marking an individual note. An excluded note produces no page, no search entry, and none of its content appears here.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'Links between notes are resolved when the site is built. A link whose target was not published points at a page saying so, rather than at the note — so following one cannot lead to something that is not here.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'One thing this site does still show you about an unpublished note is the words a published note used to refer to it. That link keeps its text exactly as the author wrote it, which often means the note’s own name and the path it had among the author’s notes. It is the author’s writing rather than anything read from the note it names, and nothing else about unpublished notes — their content, their titles, their number — is represented here.',
      ],
    },
    { kind: 'h2', parts: ['How it is built'] },
    {
      kind: 'p',
      parts: [
        'Every page is generated ahead of time and served as a static file. There is no server-side application, no database behind a page view, and no account system. Reading, navigating, following links, and browsing backlinks all work with JavaScript turned off.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'For what this site does and does not collect, see ',
        { href: '/privacy/', label: 'Privacy' },
        '.',
      ],
    },
  ],
};

const PRIVACY_EN: FixedPageProse = {
  title: 'Privacy',
  description: 'No analytics, no comments, no third-party tracking.',
  heading: 'Privacy',
  blocks: [
    { kind: 'h2', parts: ['What this site does not do'] },
    {
      kind: 'p',
      parts: [
        'There are no analytics on this site. No page view, click, scroll, reading time, or search query is measured, recorded, or reported anywhere.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'There are no comments, reactions, accounts, or sign-in. There is nothing to submit and no form to fill in.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'No third-party tracking runs here. There are no advertising or analytics scripts, no tracking pixels, no social widgets, and no embedded players. Every script, stylesheet, and font a page loads comes from this site’s own address.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'An image published from this site’s own files is served from this address like everything else, unless the site opted into external image hosting, in which case that host serves it. Images are the exception only where a note’s author linked one hosted elsewhere: that image renders from wherever it lives, so displaying it tells that host you loaded the page — the same as following a link there. Nothing on this site does that on its own; it happens only where the writing itself points outward.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'This site sets no cookies. Your theme and reader-mode choices are stored by your own browser, on your own device, and are never sent anywhere. Clearing your browser’s site data removes them.',
      ],
    },
    { kind: 'h2', parts: ['Search'] },
    {
      kind: 'p',
      parts: [
        'Search runs entirely inside your browser against a search index served as a static file. Nothing you type is transmitted to this site or to anyone else.',
      ],
    },
    { kind: 'h2', parts: ['What is unavoidable'] },
    {
      kind: 'p',
      parts: [
        'Requesting a page from any website necessarily reveals your IP address and browser details to whoever serves it. This site is served by a static hosting provider, which may keep operational request logs of its own under its own policy. Nothing beyond that is collected by this site, which has no server of its own to collect it with.',
      ],
    },
    { kind: 'h2', parts: ['Content'] },
    {
      kind: 'p',
      parts: [
        'This site is generated from a set of notes, and a note excluded from it produces no page, no search entry, and no content here. None of what it says appears. What does still appear is the words a published note used to refer to it: a link pointing at an excluded note keeps its own text — often the note’s name and the path it had — and leads to a page saying the note is not published. See ',
        { href: '/about/', label: 'About' },
        ' for how that works.',
      ],
    },
    { kind: 'p', parts: ['If any of this changes, this page changes with it.'] },
  ],
};

const ABOUT_ZH_CN: FixedPageProse = {
  title: '关于',
  description: '这个站点是什么，以及它的页面从何而来。',
  heading: '关于',
  blocks: [
    {
      kind: 'p',
      parts: [
        '{site} 是一个阅读站点。每个页面都是一篇用 Markdown 写成的笔记，提前生成为静态页面，而不是在你请求时才组装。',
      ],
    },
    { kind: 'h2', parts: ['页面如何来到这里'] },
    {
      kind: 'p',
      parts: [
        '站点由一组 Markdown 笔记构建而成。默认发布：一篇笔记除非被明确排除，否则就会成为页面；运行构建的人在配置文件中列出匹配模式，或标记单篇笔记，来决定排除什么。被排除的笔记不会产生页面、不会进入搜索，其内容也不会出现在这里。',
      ],
    },
    {
      kind: 'p',
      parts: [
        '笔记之间的链接在构建时解析。指向未发布笔记的链接会指向一个说明该笔记未发布的页面，而不是指向笔记本身——因此沿着链接走，不会到达这里不存在的内容。',
      ],
    },
    {
      kind: 'p',
      parts: [
        '关于未发布的笔记，这个站点仍会展示一件事：已发布笔记用来指代它的那些文字。该链接保留作者写下的原文，通常就是笔记自己的名称以及它在作者笔记中的路径。那是作者的写作，不是从被指名的笔记中读取的内容；未发布笔记的其他任何信息——内容、标题、数量——都不会在这里呈现。',
      ],
    },
    { kind: 'h2', parts: ['如何构建'] },
    {
      kind: 'p',
      parts: [
        '每个页面都提前生成，并以静态文件的形式提供。没有服务端应用，没有页面访问背后的数据库，也没有账号系统。关闭 JavaScript 后，阅读、导航、跟随链接和浏览反向链接都仍然可用。',
      ],
    },
    {
      kind: 'p',
      parts: [
        '关于这个站点会收集什么、不会收集什么，请见',
        { href: '/privacy/', label: '隐私' },
        '。',
      ],
    },
  ],
};

const PRIVACY_ZH_CN: FixedPageProse = {
  title: '隐私',
  description: '没有分析、没有评论、没有第三方追踪。',
  heading: '隐私',
  blocks: [
    { kind: 'h2', parts: ['这个站点不做什么'] },
    {
      kind: 'p',
      parts: [
        '这个站点没有分析工具。页面浏览、点击、滚动、阅读时长或搜索查询，都不会被测量、记录或上报到任何地方。',
      ],
    },
    {
      kind: 'p',
      parts: ['这里没有评论、回应、账号或登录。没有需要提交的内容，也没有需要填写的表单。'],
    },
    {
      kind: 'p',
      parts: [
        '这里不运行第三方追踪。没有广告或分析脚本，没有追踪像素，没有社交组件，也没有嵌入播放器。页面加载的每个脚本、样式表和字体都来自这个站点自己的地址。',
      ],
    },
    {
      kind: 'p',
      parts: [
        '从这个站点自己的文件发布的图片，和其他内容一样由这个地址提供；如果站点选择了外部图片托管，则由该主机提供。唯一的例外是笔记作者链接了托管在别处的图片：那张图片从它所在的位置加载，因此显示它就等于告诉那个主机你访问了这个页面——和点击指向那里的链接一样。这个站点自身不会这样做；只有写作本身指向外部时才会发生。',
      ],
    },
    {
      kind: 'p',
      parts: [
        '这个站点不设置 Cookie。你的主题和阅读模式选择由你自己的浏览器保存在你自己的设备上，从不发送到任何地方。清除浏览器的站点数据即可删除它们。',
      ],
    },
    { kind: 'h2', parts: ['搜索'] },
    {
      kind: 'p',
      parts: [
        '搜索完全在你的浏览器中运行，使用以静态文件形式提供的搜索索引。你输入的内容不会传输到这个站点或任何其他人。',
      ],
    },
    { kind: 'h2', parts: ['无法避免的部分'] },
    {
      kind: 'p',
      parts: [
        '从任何网站请求页面，都必然会把你的 IP 地址和浏览器信息透露给提供页面的那一方。这个站点由静态托管服务提供，对方可能按照自己的政策保留运营访问日志。除此之外，这个站点不收集任何东西——它自己没有用于收集的服务器。',
      ],
    },
    { kind: 'h2', parts: ['内容'] },
    {
      kind: 'p',
      parts: [
        '这个站点由一组笔记生成；被排除的笔记不会产生页面、不会进入搜索，其内容不会出现在这里。它说了什么都不会显示。仍会出现的，是已发布笔记用来指代它的文字：指向被排除笔记的链接保留原有文字——通常是笔记名称和它曾经的路径——并指向一个说明该笔记未发布的页面。其工作方式见',
        { href: '/about/', label: '关于' },
        '。',
      ],
    },
    { kind: 'p', parts: ['如果以上任何一点改变，这个页面也会随之改变。'] },
  ],
};

/** The locale a configured site language resolves to for these two routes. */
export function fixedPageLocale(siteLanguage: string): 'en' | 'zh-CN' {
  const primary = siteLanguage.toLowerCase().split('-')[0];
  // `zho` is the ISO 639-2/T spelling of the same language `zh` names; the
  // schema admits both, and `translate` already maps them to one locale.
  return primary === 'zh' || primary === 'zho' ? 'zh-CN' : 'en';
}

/**
 * The prose for one fixed route in the configured locale.
 *
 * `siteName` is the publisher's own title; it replaces the `{site}` token in
 * the about lead sentence so a configured site still names itself there. The
 * default is a neutral phrase rather than this project's name.
 */
export function fixedPageProse(
  kind: 'about' | 'privacy',
  language: string,
  siteName = 'This site',
): FixedPageProse {
  const locale = fixedPageLocale(language);
  const page = kind === 'about'
    ? locale === 'zh-CN' ? ABOUT_ZH_CN : ABOUT_EN
    : locale === 'zh-CN' ? PRIVACY_ZH_CN : PRIVACY_EN;
  const substitute = (parts: readonly ProsePart[]): ProsePart[] =>
    parts.map((part) => (typeof part === 'string' ? part.replaceAll('{site}', siteName) : part));
  return { ...page, blocks: page.blocks.map((block) => ({ ...block, parts: substitute(block.parts) })) };
}
