import { ArrowLeft, AudioLines, BookOpen, Check, ExternalLink, FileText, LayoutList, Pencil, Trash2, X } from 'lucide-react';
import { t } from '../../src/shared/i18n';
import { useEffect, useRef, useState } from 'react';
import type { CollectionSummary, PaperSummary } from '../../src/shared/types';
import { BlogPanel } from './BlogPanel';
import { ChatDock, type ChatDockHandle } from './ChatDock';
import { ChatPanel } from './ChatPanel';
import { api, bumpLibrary, confirmAction, fail, jobsStore, paperHref, player, playerStore, settingsStore, useFetch, useStore } from './lib';
import { PaperCover } from './Library';
import { PdfViewer, type PdfHandle, type SelectionAsk } from './PdfViewer';
import { PodcastPanel } from './PodcastPanel';
import { TabButton } from './Reader';

export function Collections() {
  const { data } = useFetch<CollectionSummary[]>('/collections');
  return (
    <div className="page">
      <header className="page-head">
        <h1 className="serif">{t('合集')}</h1>
        <span className="muted mono">{data?.length ?? ''}</span>
      </header>
      {data && !data.length && (
        <p className="muted center">
          {t('把几篇论文放在一起，做成“本周论文”或小型综述。')} <a href="#/">{t('去书架开始')}</a>
        </p>
      )}
      <div className="collections">
        {data?.map((c) => (
          <a className="collection-card" key={c.id} href={`#/collection/${c.id}`}>
            <div className="stack">
              {c.papers.slice(0, 3).map((p) => <PaperCover key={p.id} paper={p} />)}
            </div>
            <div className="grow">
              <h3 className="serif">{c.title}</h3>
              <div className="muted small">{t('{count} 篇论文', { count: c.papers.length })}</div>
              <div className="collection-counts">
                {c.podcastCount > 0 && <span><AudioLines size={12} />{c.podcastCount}</span>}
                {c.blogCount > 0 && <span><FileText size={12} />{c.blogCount}</span>}
              </div>
            </div>
          </a>
        ))}
      </div>
    </div>
  );
}

type View = 'papers' | 'blog' | 'podcast';

const toView = (tab?: string): View => (tab === 'blog' || tab === 'podcast' ? tab : 'papers');

/** How many papers stay open at once, keeping their reading position; older ones reopen at their first page. */
const KEEP_OPEN = 4;

export function CollectionView({
  id,
  tab: routeTab,
  item,
  onOpenSettings,
}: {
  id: string;
  tab?: string;
  item?: string;
  onOpenSettings(section?: 'api'): void;
}) {
  const { data: collection, error, setData } = useFetch<CollectionSummary>(`/collections/${id}`);
  const { data: allPapers } = useFetch<PaperSummary[]>('/papers');
  const settings = useStore(settingsStore)!;
  const jobs = useStore(jobsStore);
  const [view, setViewState] = useState<View>(toView(routeTab));
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  /** The paper being read on the left, or null for the overview of the collection. */
  const [reading, setReading] = useState<string | null>(!routeTab && item ? item : null);
  /** Papers whose PDF is loaded, most recent last, with the page each first opened at. */
  const [opened, setOpened] = useState<{ id: string; at?: number }[]>(!routeTab && item ? [{ id: item }] : []);
  const [ask, setAsk] = useState<(SelectionAsk & { nonce: number; source: string }) | null>(null);
  const pdfs = useRef(new Map<string, PdfHandle>());
  const dockRef = useRef<ChatDockHandle>(null);
  const nonce = useRef(0);

  useEffect(() => {
    if (routeTab) setViewState(toView(routeTab));
  }, [routeTab, item]);

  // The paper being read stays in sight in the strip of tabs, however many there are.
  useEffect(() => {
    document.querySelector('.deck-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [reading]);

  if (error) {
    return (
      <div className="page">
        <p className="center">{error}</p>
        <p className="center"><a href="#/collections">{t('返回合集')}</a></p>
      </div>
    );
  }
  if (!collection) return null;

  const backend = settings.agent.backend;
  const agentName = settings.agent.models[backend] ? `${backend} · ${settings.agent.models[backend]}` : backend;
  const busy = (kinds: string[]) => Object.values(jobs).some((j) => j.paperId === id && j.status === 'running' && kinds.includes(j.kind));
  const candidates = (allPapers ?? []).filter((p) => !collection.paperIds.includes(p.id));
  const members = collection.papers;
  const current = members.find((p) => p.id === reading);
  const live = opened.filter((o) => members.some((p) => p.id === o.id));

  // Keeps what's open across a reload, without adding to the browser history.
  const remember = (next: View, paper: string | null) =>
    history.replaceState(null, '', `#/collection/${id}${next !== 'papers' ? `?tab=${next}` : paper ? `?item=${paper}` : ''}`);

  const setView = (next: View) => {
    setViewState(next);
    remember(next, reading);
  };

  /** Reads a paper of the collection on the left, at a page if given. */
  const read = (paper: string | null, page?: number) => {
    setViewState('papers');
    setReading(paper);
    remember('papers', paper);
    if (!paper) return;
    const handle = pdfs.current.get(paper);
    setOpened((list) => [...list.filter((o) => o.id !== paper), { id: paper, at: handle ? undefined : page }].slice(-KEEP_OPEN));
    // The PDF has to be visible before it can scroll.
    if (handle && page) requestAnimationFrame(() => handle.goToPage(page));
  };

  /** A citation opens the paper it points into, at that page: beside the chat if it's still here, on its own page if not. */
  const openSource = (page: number, source?: string) => {
    if (!source) return;
    if (members.some((p) => p.id === source)) read(source, page);
    else location.hash = paperHref(source, undefined, undefined, page);
  };

  const patch = async (body: { title?: string; paperIds?: string[] }) => {
    try {
      setData(await api<CollectionSummary>(`/collections/${id}`, { method: 'PATCH', body }));
    } catch (err) {
      fail(err);
    }
  };

  return (
    <div className="reader">
      <div className="reader-bar">
        <a className="icon" href="#/collections" title={t('返回合集')}><ArrowLeft size={17} /></a>
        <div className="view-tabs" role="tablist">
          <TabButton<View> id="papers" tab={view} setTab={setView} busy={false}><BookOpen size={14} />{t('论文')}</TabButton>
          <TabButton<View> id="podcast" tab={view} setTab={setView} busy={busy(['script', 'synth'])}><AudioLines size={14} />{t('播客')}</TabButton>
          <TabButton<View> id="blog" tab={view} setTab={setView} busy={busy(['blog'])}><FileText size={14} />{t('博客')}</TabButton>
        </div>
        {editing ? (
          <form
            className="title-edit"
            onSubmit={async (e) => {
              e.preventDefault();
              await patch({ title });
              setEditing(false);
            }}
          >
            <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} aria-label={t('合集名称')} />
            <button className="icon" title={t('保存')}><Check size={15} /></button>
            <button type="button" className="icon" title={t('取消')} onClick={() => setEditing(false)}><X size={15} /></button>
          </form>
        ) : (
          <div className="reader-title">
            <span className="serif">{collection.title}</span>
            <button className="icon faint" title={t('修改名称')} onClick={() => { setTitle(collection.title); setEditing(true); }}><Pencil size={13} /></button>
          </div>
        )}
        <div className="spacer" />
        <button
          className="icon danger"
          title={t('删除合集')}
          onClick={async () => {
            if (await confirmAction(t('把这个合集和它生成的内容移到 Vault 回收站？论文本身不受影响。'), t('删除'))) {
              try {
                await api(`/collections/${id}`, { method: 'DELETE' });
                if (playerStore.get().paperId === id) player.close();
                bumpLibrary();
                location.hash = '#/collections';
              } catch (err) {
                fail(err);
              }
            }
          }}
        >
          <Trash2 size={16} />
        </button>
      </div>
      <div className="reader-main">
        <div className="deck" style={view === 'papers' ? undefined : { display: 'none' }}>
          <div className="deck-tabs" role="tablist" aria-label={t('合集里的论文')}>
            <button role="tab" aria-selected={!current} className={`deck-tab overview ${current ? '' : 'on'}`} onClick={() => read(null)}>
              <LayoutList size={14} />
              <span>{t('概览')}</span>
            </button>
            <span className="deck-sep" />
            {members.map((paper, i) => (
              <button
                key={paper.id}
                role="tab"
                aria-selected={paper.id === reading}
                className={`deck-tab ${paper.id === reading ? 'on' : ''}`}
                title={paper.title}
                onClick={() => read(paper.id)}
              >
                <span className="deck-n mono">{i + 1}</span>
                <span className="deck-name">{paper.title}</span>
              </button>
            ))}
            <div className="spacer" />
            {current && (
              <a className="icon deck-out" href={paperHref(current.id)} title={t('在阅读器中打开')}>
                <ExternalLink size={14} />
              </a>
            )}
          </div>
          <div className="deck-body">
            {!current && (
              <div className="collection-main">
                <div className="overview-head">
                  <h2 className="serif">{collection.title}</h2>
                  <span className="muted small">{t('{count} 篇论文', { count: members.length })}</span>
                </div>
                <p className="muted small">{t('已经生成的内容不会因为增减论文而改变，新生成的内容才会用到最新的列表。')}</p>
                <div className="members">
                  {members.map((paper, i) => (
                    <div className="member" key={paper.id}>
                      <button className="member-open" onClick={() => read(paper.id)} title={t('在左侧阅读')}>
                        <span className="member-n mono">{i + 1}</span>
                        <PaperCover paper={paper} />
                      </button>
                      <div className="member-body">
                        <button className="member-title serif" onClick={() => read(paper.id)}>{paper.title}</button>
                        <div className="muted small">
                          {paper.authors.slice(0, 3).join(', ')}{paper.authors.length > 3 ? t(' 等') : ''}
                          {paper.year ? ` · ${paper.year}` : ''} · {t('{count} 页', { count: paper.pages })}
                        </div>
                        {paper.textChars < 50 && <div className="over small">{t('没有可提取的文字，生成时会跳过这篇')}</div>}
                        {paper.abstract && <div className="member-abstract">{paper.abstract}</div>}
                      </div>
                      <div className="member-tools">
                        <a className="icon" href={paperHref(paper.id)} title={t('在阅读器中打开')}><ExternalLink size={14} /></a>
                        <button
                          className="icon"
                          title={members.length <= 2 ? t('合集至少要有两篇论文') : t('从合集移除')}
                          disabled={members.length <= 2}
                          onClick={() => patch({ paperIds: collection.paperIds.filter((p) => p !== paper.id) })}
                        >
                          <X size={15} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                {candidates.length > 0 && (
                  <select
                    className="member-add"
                    aria-label={t('添加论文到合集')}
                    value=""
                    onChange={(e) => e.target.value && patch({ paperIds: [...collection.paperIds, e.target.value] })}
                  >
                    <option value="">{t('添加论文…')}</option>
                    {candidates.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                  </select>
                )}
              </div>
            )}
            {/* Open papers stay mounted, so switching between them keeps each one's reading position. */}
            {live.map(({ id: paper, at }) => (
              <PdfViewer
                key={paper}
                ref={(handle) => {
                  if (handle) pdfs.current.set(paper, handle);
                  else pdfs.current.delete(paper);
                }}
                url={`/api/papers/${paper}/pdf`}
                initialPage={at}
                hidden={paper !== reading}
                onAsk={(next) => {
                  dockRef.current?.reveal();
                  setAsk({ ...next, source: paper, nonce: ++nonce.current });
                }}
              />
            ))}
          </div>
        </div>
        {view === 'podcast' && (
          <div className="main-view">
            <PodcastPanel
              paperId={id}
              initialItem={routeTab === 'podcast' ? item : undefined}
              agentName={agentName}
              onOpenSettings={() => onOpenSettings('api')}
            />
          </div>
        )}
        {view === 'blog' && (
          <div className="main-view">
            <BlogPanel
              paperId={id}
              initialItem={routeTab === 'blog' ? item : undefined}
              agentName={agentName}
              onCite={openSource}
            />
          </div>
        )}
        <ChatDock
          ref={dockRef}
          busy={busy(['assistant'])}
          notice={!collection.papers.some((p) => p.textChars >= 50) && <div className="notice err tight">{t('合集里没有可提取文字的论文')}</div>}
        >
          <ChatPanel key={id} paperId={id} ask={ask} sources={members.map((p) => p.id)} onCite={openSource} />
        </ChatDock>
      </div>
    </div>
  );
}
