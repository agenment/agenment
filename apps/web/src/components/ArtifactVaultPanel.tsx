import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Eye,
  FileCode2,
  FolderTree,
  GitPullRequest,
  Image as ImageIcon,
  Layers,
  MessageSquarePlus,
  Plus,
  Table2,
  Upload,
  X
} from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';
import { useEscapeKey } from '../lib/useEscapeKey';

interface ArtifactRow {
  id: string;
  title: string;
  description: string;
  layer: 'deliverable' | 'evidence';
  artifact_type: 'image' | 'pdf' | 'table' | 'video' | 'code_diff' | 'markdown' | 'report' | 'file';
  mime_type: string;
  current_version: number;
  review_status: 'pending' | 'approved' | 'rework_requested';
  storage_driver: string;
  sha256: string;
  size_bytes: number;
  filename: string;
  producer_name: string | null;
  work_order_id: string | null;
  work_order_code: string | null;
  open_annotations_count: number;
  git_links_count: number;
  updated_at: string;
}

interface AnnotationRow {
  id: string;
  annotation_type: 'region' | 'line' | 'general';
  region_json: { x?: number; y?: number; w?: number; h?: number; page?: number };
  line_range_json: { file?: string; startLine?: number; endLine?: number };
  author_name: string;
  comment: string;
  status: 'open' | 'routed_rework' | 'resolved';
  routed_to_name?: string | null;
  created_at: string;
}

interface ArtifactDetail {
  artifact: ArtifactRow;
  versions: Array<{ id: string; version_no: number; filename: string; sha256: string; size_bytes: number; storage_driver: string; text_preview: string; created_at: string }>;
  annotations: AnnotationRow[];
  gitLinks: Array<{ id: string; provider: string; repo_full_name: string; branch_name: string; pr_number: number | null; ci_status: string; ci_summary: string }>;
  preview: {
    contentUrl: string;
    artifactType: string;
    mimeType: string;
    table?: { headers: string[]; rows: string[][]; totalRows: number };
    diffStats?: { additions: number; deletions: number; files: string[] };
    diffLines?: string[];
  };
}

interface VirtualFileRow {
  id: string;
  virtual_path: string;
  artifact_id: string;
  artifact_title: string;
  layer: string;
  artifact_type: string;
  sha256: string;
  size_bytes: number;
  project_code: string | null;
}

interface GitLinkRow {
  id: string;
  provider: 'github' | 'gitlab' | 'gitee';
  repo_full_name: string;
  branch_name: string;
  pr_number: number | null;
  pr_url: string;
  ci_status: 'pending' | 'running' | 'success' | 'failure';
  ci_summary: string;
  work_order_code: string | null;
  synced_at: string | null;
}

const LAYER_LABELS: Record<string, string> = {
  deliverable: '交付成品',
  evidence: '验收证据'
};

const TYPE_LABELS: Record<string, string> = {
  image: '图片',
  pdf: 'PDF',
  table: '表格',
  video: '视频',
  code_diff: '代码 Diff',
  markdown: '文档',
  report: '报告',
  file: '文件'
};

export const ArtifactVaultPanel: React.FC<{
  ctx: ApiContext;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ ctx, onToast }) => {
  const [subTab, setSubTab] = useState<'all' | 'deliverable' | 'evidence' | 'virtual' | 'git'>('all');
  const [storageDriver, setStorageDriver] = useState('local_cas');
  const [artifacts, setArtifacts] = useState<ArtifactRow[]>([]);
  const [virtualFiles, setVirtualFiles] = useState<VirtualFileRow[]>([]);
  const [gitLinks, setGitLinks] = useState<GitLinkRow[]>([]);
  const [showUpload, setShowUpload] = useState(false);
  const [detail, setDetail] = useState<ArtifactDetail | null>(null);
  const [busy, setBusy] = useState(false);

  // Upload form
  const [upTitle, setUpTitle] = useState('');
  const [upLayer, setUpLayer] = useState<'deliverable' | 'evidence'>('deliverable');
  const [upType, setUpType] = useState<ArtifactRow['artifact_type']>('code_diff');
  const [upFilename, setUpFilename] = useState('changes.diff');
  const [upMime, setUpMime] = useState('text/x-diff');
  const [upText, setUpText] = useState('diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,3 +1,4 @@\n export const version = 2;\n+export const vaultEnabled = true;\n');
  const [upBase64, setUpBase64] = useState<string | null>(null);
  const [upVirtualPath, setUpVirtualPath] = useState('');

  // Region / Line annotation form
  const imgContainerRef = useRef<HTMLDivElement | null>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [selectedBox, setSelectedBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [selectedLine, setSelectedLine] = useState<number | null>(null);
  const [annComment, setAnnComment] = useState('');
  const [routeRework, setRouteRework] = useState(true);

  useEscapeKey(showUpload, () => setShowUpload(false));
  useEscapeKey(Boolean(detail), () => setDetail(null));

  const load = async () => {
    const [aRes, vfRes, glRes] = await Promise.all([
      apiFetch<{ storageDriver: string; artifacts: ArtifactRow[] }>('/api/artifacts', ctx),
      apiFetch<{ files: VirtualFileRow[] }>('/api/virtual-files', ctx),
      apiFetch<{ gitLinks: GitLinkRow[] }>('/api/git-links', ctx)
    ]);
    setStorageDriver(aRes.storageDriver || 'local_cas');
    setArtifacts(aRes.artifacts);
    setVirtualFiles(vfRes.files);
    setGitLinks(glRes.gitLinks);
  };

  useEffect(() => {
    load().catch(() => undefined);
  }, [ctx.companyId]);

  const openDetail = async (id: string) => {
    try {
      const res = await apiFetch<ArtifactDetail>(`/api/artifacts/${id}`, ctx);
      setDetail(res);
      setSelectedBox(null);
      setSelectedLine(null);
      setAnnComment('');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '加载资产详情失败', true);
    }
  };

  const handleFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUpFilename(file.name);
    setUpMime(file.type || 'application/octet-stream');
    if (!upTitle.trim()) setUpTitle(file.name);
    if (file.type.startsWith('image/')) setUpType('image');
    else if (file.type === 'application/pdf') setUpType('pdf');
    else if (file.type.startsWith('video/')) setUpType('video');
    else if (file.name.endsWith('.csv') || file.name.endsWith('.tsv')) setUpType('table');
    else if (file.name.endsWith('.diff') || file.name.endsWith('.patch')) setUpType('code_diff');
    else setUpType('file');

    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      setUpBase64(base64);
    };
    reader.readAsDataURL(file);
  };

  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!upTitle.trim()) return;
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        title: upTitle.trim(),
        layer: upLayer,
        artifactType: upType,
        filename: upFilename.trim() || 'artifact.txt',
        mimeType: upMime.trim() || 'text/plain',
        virtualPath: upVirtualPath.trim() || undefined
      };
      if (upBase64) payload.contentBase64 = upBase64;
      else payload.contentText = upText;

      await apiFetch('/api/artifacts', ctx, { method: 'POST', body: payload });
      onToast('已写入对象存储资产仓库');
      setShowUpload(false);
      setUpTitle('');
      setUpBase64(null);
      setUpVirtualPath('');
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '上传失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitAnnotation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !annComment.trim()) return;
    setBusy(true);
    try {
      const annType = selectedBox ? 'region' : selectedLine ? 'line' : 'general';
      const res = await apiFetch<{ routedRework: boolean }>(`/api/artifacts/${detail.artifact.id}/annotations`, ctx, {
        method: 'POST',
        body: {
          annotationType: annType,
          region: selectedBox ?? undefined,
          lineRange: selectedLine ? { startLine: selectedLine, endLine: selectedLine } : undefined,
          comment: annComment.trim(),
          routeRework
        }
      });
      onToast(res.routedRework ? '批注已提交并自动路由回原执行会话返工' : '批注已保存');
      setAnnComment('');
      setSelectedBox(null);
      setSelectedLine(null);
      await openDetail(detail.artifact.id);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '提交批注失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleResolveAnnotation = async (annId: string) => {
    if (!detail) return;
    try {
      await apiFetch(`/api/artifacts/${detail.artifact.id}/annotations/${annId}/resolve`, ctx, { method: 'POST', body: {} });
      onToast('批注已标记解决');
      await openDetail(detail.artifact.id);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', true);
    }
  };

  const filteredArtifacts = artifacts.filter((a) => {
    if (subTab === 'deliverable') return a.layer === 'deliverable';
    if (subTab === 'evidence') return a.layer === 'evidence';
    return true;
  });

  const buildContentUrl = (artifactId: string) => {
    const qs = new URLSearchParams();
    if (ctx.companyId) qs.set('companyId', ctx.companyId);
    return `/api/artifacts/${artifactId}/content?${qs.toString()}`;
  };

  const onImgMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = imgContainerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setDragStart({ x, y });
    setSelectedBox({ x, y, w: 0.02, h: 0.02 });
  };

  const onImgMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!dragStart) return;
    const rect = imgContainerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const curX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const curY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setSelectedBox({
      x: Math.min(dragStart.x, curX),
      y: Math.min(dragStart.y, curY),
      w: Math.max(0.02, Math.abs(curX - dragStart.x)),
      h: Math.max(0.02, Math.abs(curY - dragStart.y))
    });
  };

  const onImgMouseUp = () => setDragStart(null);

  return (
    <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <Layers className="w-4 h-4 text-zinc-700" /> 对象存储资产中心与在线批注审阅
          </h3>
          <p className="text-xs text-stone-500 mt-0.5">
            存储驱动：<span className="font-mono text-zinc-700">{storageDriver === 's3' ? 'MinIO / S3 对象存储' : '内容寻址本地 CAS'}</span> · 支持图片划区批注返工、PDF、CSV 表格、视频与代码 Diff 在线预览
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowUpload(true)}
          className="px-3 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 inline-flex items-center gap-1.5 cursor-pointer"
        >
          <Upload className="w-3.5 h-3.5" /> 上传交付物 / 证据
        </button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {[
          { id: 'all', label: `全部资产 (${artifacts.length})` },
          { id: 'deliverable', label: `交付成品 (${artifacts.filter((a) => a.layer === 'deliverable').length})` },
          { id: 'evidence', label: `验收证据 (${artifacts.filter((a) => a.layer === 'evidence').length})` },
          { id: 'virtual', label: `虚拟文件空间 (${virtualFiles.length})` },
          { id: 'git', label: `Git PR / CI 联动 (${gitLinks.length})` }
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setSubTab(t.id as typeof subTab)}
            className={`px-3 py-1 rounded-xl text-xs cursor-pointer transition ${
              subTab === t.id ? 'bg-zinc-900 text-white font-medium' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {(subTab === 'all' || subTab === 'deliverable' || subTab === 'evidence') && (
        filteredArtifacts.length === 0 ? (
          <div className="py-8 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
            当前分层暂无对象存储资产，可点击右上角上传图片、CSV 表格、PDF、视频或代码 Diff。
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {filteredArtifacts.map((a) => (
              <div key={a.id} className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/40 flex flex-col justify-between gap-2 text-xs">
                <div className="space-y-1">
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-semibold text-zinc-900 leading-snug">{a.title}</span>
                    <span className={`px-1.5 py-0.5 rounded text-[10px] shrink-0 ${a.layer === 'deliverable' ? 'bg-zinc-900 text-white' : 'bg-sky-100 text-sky-800'}`}>
                      {LAYER_LABELS[a.layer] || a.layer}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-[10px] text-stone-500">
                    <span className="px-1.5 py-0.5 rounded bg-white border border-stone-200">{TYPE_LABELS[a.artifact_type] || a.artifact_type}</span>
                    <span className="px-1.5 py-0.5 rounded bg-white border border-stone-200 font-mono">v{a.current_version}</span>
                    <span className="px-1.5 py-0.5 rounded bg-white border border-stone-200 font-mono">{Math.max(1, Math.round((a.size_bytes || 0) / 1024))} KB</span>
                    {a.open_annotations_count > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                        {a.open_annotations_count} 条待返工批注
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-stone-500 font-mono truncate">{a.filename}</div>
                </div>
                <div className="flex items-center justify-between pt-1.5 border-t border-stone-200/70">
                  <span className="text-[10px] text-stone-500 truncate">
                    {a.work_order_code || '独立资产'} · {a.producer_name || '系统'}
                  </span>
                  <button
                    type="button"
                    onClick={() => openDetail(a.id)}
                    className="px-2.5 py-1 rounded-lg bg-white border border-stone-300 text-[11px] font-medium text-zinc-800 hover:bg-stone-100 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Eye className="w-3 h-3" /> 预览与批注
                  </button>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {subTab === 'virtual' && (
        virtualFiles.length === 0 ? (
          <div className="py-8 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
            尚未挂载虚拟文件树路径，上传资产时填写虚拟路径（如 `/designs/home-v2.png`）即可自动归集。
          </div>
        ) : (
          <div className="space-y-1.5">
            {virtualFiles.map((vf) => (
              <div key={vf.id} className="px-3 py-2 rounded-xl border border-stone-200 bg-stone-50/40 flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <FolderTree className="w-3.5 h-3.5 text-stone-500 shrink-0" />
                  <span className="font-mono text-zinc-900 truncate">{vf.virtual_path}</span>
                  <span className="text-[10px] text-stone-500 shrink-0">{vf.artifact_title}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[10px] font-mono text-stone-400">{vf.sha256.slice(0, 10)}</span>
                  <button
                    type="button"
                    onClick={() => openDetail(vf.artifact_id)}
                    className="px-2 py-0.5 rounded-lg border border-stone-300 bg-white text-[11px] cursor-pointer"
                  >
                    打开
                  </button>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {subTab === 'git' && (
        gitLinks.length === 0 ? (
          <div className="py-8 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
            暂无 GitHub / GitLab / Gitee PR 与 CI 状态联动记录。
          </div>
        ) : (
          <div className="space-y-2">
            {gitLinks.map((g) => (
              <div key={g.id} className="p-3 rounded-xl border border-stone-200 bg-stone-50/40 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <GitPullRequest className="w-4 h-4 text-zinc-700 shrink-0" />
                  <span className="px-1.5 py-0.5 rounded bg-stone-200 text-[10px] uppercase font-mono">{g.provider}</span>
                  <span className="font-mono font-medium text-zinc-900">{g.repo_full_name}</span>
                  {g.pr_number && <span className="text-stone-500 font-mono">#{g.pr_number}</span>}
                  {g.branch_name && <span className="text-[11px] text-stone-500 font-mono">{g.branch_name}</span>}
                </div>
                <div className="flex items-center gap-2">
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                    g.ci_status === 'success' ? 'bg-emerald-100 text-emerald-800' :
                    g.ci_status === 'failure' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                  }`}>
                    CI: {g.ci_status}
                  </span>
                  <span className="text-[11px] text-stone-500 max-w-xs truncate">{g.ci_summary}</span>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {/* Upload Modal */}
      {showUpload && (
        <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4" onClick={() => setShowUpload(false)}>
          <form onSubmit={handleUpload} onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl border border-stone-200 shadow-2xl w-full max-w-lg p-6 space-y-3 animate-modal-in">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-zinc-900">上传资产至对象存储</h3>
              <button type="button" onClick={() => setShowUpload(false)} className="p-1 text-stone-400 hover:text-zinc-900 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input required value={upTitle} onChange={(e) => setUpTitle(e.target.value)} placeholder="资产标题" className="px-3 py-2 text-xs rounded-xl border border-stone-200" />
              <select value={upLayer} onChange={(e) => setUpLayer(e.target.value as 'deliverable' | 'evidence')} className="px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white">
                <option value="deliverable">交付成品 (Deliverable)</option>
                <option value="evidence">验收证据 (Evidence)</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <select value={upType} onChange={(e) => setUpType(e.target.value as ArtifactRow['artifact_type'])} className="px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white">
                <option value="image">图片（支持划区批注）</option>
                <option value="code_diff">代码 Diff（支持行级批注）</option>
                <option value="table">CSV / TSV 表格</option>
                <option value="pdf">PDF 文档</option>
                <option value="video">视频</option>
                <option value="markdown">Markdown 文档</option>
              </select>
              <input value={upVirtualPath} onChange={(e) => setUpVirtualPath(e.target.value)} placeholder="虚拟路径（选填，如 /releases/v2.diff）" className="px-3 py-2 text-xs font-mono rounded-xl border border-stone-200" />
            </div>
            <div className="p-3 rounded-xl bg-stone-50 border border-dashed border-stone-300 text-xs">
              <label className="block text-[11px] text-stone-600 mb-1">选择本地文件（图片/PDF/视频/CSV/Diff，最大 15MB）</label>
              <input type="file" onChange={handleFilePick} className="text-xs w-full" />
              {upBase64 && <div className="text-[11px] text-emerald-700 mt-1">已读取文件：{upFilename}（{upMime}）</div>}
            </div>
            {!upBase64 && (
              <textarea
                rows={5}
                value={upText}
                onChange={(e) => setUpText(e.target.value)}
                placeholder="或直接粘贴代码 Diff / CSV 表格 / SVG / Markdown 文本"
                className="w-full px-3 py-2 text-xs font-mono rounded-xl border border-stone-200"
              />
            )}
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => setShowUpload(false)} className="flex-1 py-2 rounded-xl border border-stone-200 text-xs cursor-pointer">取消</button>
              <button type="submit" disabled={busy} className="flex-1 py-2 rounded-xl bg-zinc-900 text-white text-xs font-medium disabled:opacity-50 cursor-pointer">
                {busy ? '上传中…' : '确认上传入库'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Rich Online Preview + Interactive Region / Line Annotation Modal */}
      {detail && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4" onClick={() => setDetail(null)}>
          <div onClick={(e) => e.stopPropagation()} className="bg-white rounded-2xl border border-stone-200 shadow-2xl w-full max-w-5xl max-h-[88vh] flex flex-col overflow-hidden animate-modal-in">
            <div className="px-6 py-4 border-b border-stone-200 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-sm font-semibold text-zinc-900">{detail.artifact.title}</h3>
                  <span className="px-2 py-0.5 rounded-full bg-stone-200 text-[10px] font-mono">v{detail.artifact.current_version}</span>
                  <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-800 text-[10px]">{TYPE_LABELS[detail.artifact.artifact_type]}</span>
                </div>
                <div className="text-[11px] text-stone-500 mt-0.5 font-mono">
                  SHA-256: {detail.versions[0]?.sha256?.slice(0, 16)}… · 驱动: {detail.versions[0]?.storage_driver}
                </div>
              </div>
              <button type="button" onClick={() => setDetail(null)} className="p-1.5 rounded-xl text-stone-400 hover:text-zinc-900 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 flex-1 min-h-0 overflow-hidden">
              {/* Left: Rich Online Preview Surface */}
              <div className="lg:col-span-8 p-5 overflow-y-auto bg-stone-50/70 border-r border-stone-200 space-y-3">
                {detail.artifact.artifact_type === 'image' && (
                  <div className="space-y-2">
                    <div className="text-[11px] text-stone-600 flex items-center gap-1.5">
                      <ImageIcon className="w-3.5 h-3.5" /> 在图片上按住鼠标左键拖拽，可直接框选划区批注返工位置
                    </div>
                    <div
                      ref={imgContainerRef}
                      onMouseDown={onImgMouseDown}
                      onMouseMove={onImgMouseMove}
                      onMouseUp={onImgMouseUp}
                      className="relative inline-block max-w-full border border-stone-300 rounded-xl overflow-hidden select-none cursor-crosshair bg-white"
                    >
                      <img src={buildContentUrl(detail.artifact.id)} alt={detail.artifact.title} className="max-h-[54vh] block pointer-events-none" />
                      {detail.annotations
                        .filter((an) => an.annotation_type === 'region' && an.region_json?.w)
                        .map((an, i) => (
                          <div
                            key={an.id}
                            title={an.comment}
                            style={{
                              left: `${(an.region_json.x || 0) * 100}%`,
                              top: `${(an.region_json.y || 0) * 100}%`,
                              width: `${(an.region_json.w || 0.1) * 100}%`,
                              height: `${(an.region_json.h || 0.1) * 100}%`
                            }}
                            className={`absolute border-2 rounded ${an.status === 'resolved' ? 'border-emerald-500 bg-emerald-400/15' : 'border-rose-500 bg-rose-400/15'}`}
                          >
                            <span className="px-1 bg-rose-600 text-white text-[10px] font-bold">#{i + 1}</span>
                          </div>
                        ))}
                      {selectedBox && (
                        <div
                          style={{
                            left: `${selectedBox.x * 100}%`,
                            top: `${selectedBox.y * 100}%`,
                            width: `${selectedBox.w * 100}%`,
                            height: `${selectedBox.h * 100}%`
                          }}
                          className="absolute border-2 border-dashed border-amber-500 bg-amber-300/20 pointer-events-none"
                        />
                      )}
                    </div>
                  </div>
                )}

                {detail.artifact.artifact_type === 'code_diff' && (
                  <div className="space-y-2">
                    <div className="text-[11px] text-stone-600 flex items-center justify-between">
                      <span className="flex items-center gap-1"><FileCode2 className="w-3.5 h-3.5" /> 点击任意代码行可发起行级批注返工</span>
                      {detail.preview.diffStats && (
                        <span className="font-mono">
                          <span className="text-emerald-700">+{detail.preview.diffStats.additions}</span>{' '}
                          <span className="text-rose-700">-{detail.preview.diffStats.deletions}</span>
                        </span>
                      )}
                    </div>
                    <div className="rounded-xl border border-stone-200 bg-zinc-950 text-zinc-100 font-mono text-[11px] overflow-x-auto max-h-[54vh]">
                      {(detail.preview.diffLines || []).map((line, idx) => {
                        const lineNo = idx + 1;
                        const isAdd = line.startsWith('+') && !line.startsWith('+++');
                        const isDel = line.startsWith('-') && !line.startsWith('---');
                        const isHunk = line.startsWith('@@');
                        return (
                          <div
                            key={idx}
                            onClick={() => setSelectedLine(lineNo)}
                            className={`px-3 py-0.5 flex gap-3 cursor-pointer hover:bg-white/10 ${
                              selectedLine === lineNo ? 'ring-1 ring-amber-400 bg-amber-500/20' :
                              isAdd ? 'bg-emerald-950/60 text-emerald-200' :
                              isDel ? 'bg-rose-950/60 text-rose-200' :
                              isHunk ? 'bg-sky-950/60 text-sky-300' : ''
                            }`}
                          >
                            <span className="w-7 text-right text-zinc-500 select-none shrink-0">{lineNo}</span>
                            <span className="whitespace-pre">{line}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {detail.artifact.artifact_type === 'table' && detail.preview.table && (
                  <div className="space-y-2">
                    <div className="text-[11px] text-stone-600 flex items-center gap-1.5">
                      <Table2 className="w-3.5 h-3.5" /> 表格在线预览（共 {detail.preview.table.totalRows} 行）
                    </div>
                    <div className="overflow-x-auto rounded-xl border border-stone-200 bg-white">
                      <table className="w-full text-xs text-left">
                        <thead className="bg-stone-100 border-b border-stone-200 text-stone-600">
                          <tr>{detail.preview.table.headers.map((h, i) => <th key={i} className="px-3 py-2">{h}</th>)}</tr>
                        </thead>
                        <tbody className="divide-y divide-stone-100 tabular-nums">
                          {detail.preview.table.rows.map((r, ri) => (
                            <tr key={ri}>{r.map((cell, ci) => <td key={ci} className="px-3 py-1.5 text-zinc-800">{cell}</td>)}</tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {detail.artifact.artifact_type === 'pdf' && (
                  <iframe src={buildContentUrl(detail.artifact.id)} title={detail.artifact.title} className="w-full h-[56vh] rounded-xl border border-stone-200 bg-white" />
                )}

                {detail.artifact.artifact_type === 'video' && (
                  <video src={buildContentUrl(detail.artifact.id)} controls className="w-full max-h-[56vh] rounded-xl border border-stone-200 bg-black" />
                )}

                {!['image', 'code_diff', 'table', 'pdf', 'video'].includes(detail.artifact.artifact_type) && (
                  <pre className="p-4 rounded-xl border border-stone-200 bg-white text-xs whitespace-pre-wrap leading-relaxed">
                    {detail.versions[0]?.text_preview || '二进制文件可通过下载接口获取原始内容'}
                  </pre>
                )}
              </div>

              {/* Right: Annotations & Rework Routing */}
              <div className="lg:col-span-4 p-4 flex flex-col gap-3 overflow-y-auto">
                <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                  <MessageSquarePlus className="w-3.5 h-3.5" /> 批注与返工流（{detail.annotations.length}）
                </div>

                <form onSubmit={handleSubmitAnnotation} className="p-3 rounded-xl bg-stone-50 border border-stone-200 space-y-2 text-xs">
                  {selectedBox && (
                    <div className="text-[11px] text-amber-800 bg-amber-50 px-2 py-1 rounded-lg">
                      已框选区域：({Math.round(selectedBox.x * 100)}%, {Math.round(selectedBox.y * 100)}%) · {Math.round(selectedBox.w * 100)}%×{Math.round(selectedBox.h * 100)}%
                    </div>
                  )}
                  {selectedLine && (
                    <div className="text-[11px] text-amber-800 bg-amber-50 px-2 py-1 rounded-lg">
                      已选中代码第 {selectedLine} 行
                    </div>
                  )}
                  <textarea
                    required
                    rows={3}
                    value={annComment}
                    onChange={(e) => setAnnComment(e.target.value)}
                    placeholder="填写修改意见或缺陷说明…"
                    className="w-full px-2.5 py-2 text-xs rounded-lg border border-stone-200 bg-white resize-none"
                  />
                  <label className="flex items-center gap-1.5 text-[11px] text-stone-600 cursor-pointer">
                    <input type="checkbox" checked={routeRework} onChange={(e) => setRouteRework(e.target.checked)} />
                    提交后自动打回原执行会话返工
                  </label>
                  <button type="submit" disabled={busy} className="w-full py-1.5 rounded-lg bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 cursor-pointer">
                    <Plus className="w-3 h-3 inline mr-1" />提交批注
                  </button>
                </form>

                <div className="space-y-2">
                  {detail.annotations.map((an) => (
                    <div key={an.id} className="p-2.5 rounded-xl border border-stone-200 bg-white text-xs space-y-1">
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-medium text-zinc-900">{an.author_name || '评审人'}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] ${
                          an.status === 'resolved' ? 'bg-emerald-100 text-emerald-800' :
                          an.status === 'routed_rework' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                        }`}>
                          {an.status === 'resolved' ? '已解决' : an.status === 'routed_rework' ? '已路由返工' : '待处理'}
                        </span>
                      </div>
                      <p className="text-stone-700 leading-relaxed">{an.comment}</p>
                      {an.status !== 'resolved' && (
                        <button
                          type="button"
                          onClick={() => handleResolveAnnotation(an.id)}
                          className="text-[11px] text-emerald-700 hover:underline inline-flex items-center gap-1 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3 h-3" /> 标记已解决
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
