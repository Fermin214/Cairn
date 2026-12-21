import { useEffect, useState } from 'react';
import type { ManagedComment, ManagedComments } from '../../contracts.ts';
import { api, mediaUrl } from '../api.ts';
import { useStudio } from '../context.ts';
import { Button, Header, TextField } from '../components/ui.tsx';
import bird from '../../../../site/src/assets/comment-avatars/bird.webp?url';
import cat from '../../../../site/src/assets/comment-avatars/cat.webp?url';
import deer from '../../../../site/src/assets/comment-avatars/deer.webp?url';
import fox from '../../../../site/src/assets/comment-avatars/fox.webp?url';
import shiba from '../../../../site/src/assets/comment-avatars/shiba.webp?url';
import squirrel from '../../../../site/src/assets/comment-avatars/squirrel.webp?url';

const presets = [bird, cat, deer, fox, shiba, squirrel];
function Avatar({ comment }: { comment: ManagedComment }) {
  const { overview } = useStudio();
  const fallback = comment.isOwner && overview?.avatarMediaId ? mediaUrl(overview.avatarMediaId) :
    presets[Array.from(comment.id).reduce((sum, char) => (Math.imul(sum, 31) + char.charCodeAt(0)) >>> 0, 0) % presets.length];
  const [source, setSource] = useState(fallback);
  useEffect(() => {
    setSource(fallback);
    if (!comment.avatar || comment.isOwner) return;
    let active = true;
    const img = new Image(); img.src = comment.avatar;
    void img.decode().then(() => { if (active) setSource(img.src); }).catch(() => {});
    return () => { active = false; };
  }, [comment.avatar, comment.isOwner, fallback]);
  return <img className="managed-comment-avatar" src={source} alt="" />;
}

export function CommentsView() {
  const { overview, notify, confirm, refresh } = useStudio();
  const workspace = overview?.workspaceId;
  const [status, setStatus] = useState<'all' | 'pending'>('all');
  const [result, setResult] = useState<ManagedComments>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ id: string; body: string }>();
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    let active = true;
    setResult(undefined); setError('');
    void api<ManagedComments>(`/comments?status=${status}`, 'GET', undefined, false, workspace)
      .then(value => { if (active) setResult(value); }, failure => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [workspace, status, generation]);
  const reload = () => { setGeneration(value => value + 1); refresh(); };
  async function act(comment: ManagedComment, operation: 'approve' | 'reply' | 'remove' | 'retry') {
    if (operation === 'remove' && !await confirm('删除评论？', '删除')) return;
    setBusy(true);
    try {
      const response = await api<Pick<ManagedComment, 'notification'>>(`/comments/${comment.id}${operation === 'remove' ? '' : '/' + operation}`, operation === 'remove' ? 'DELETE' : 'POST',
        operation === 'reply' ? { body: reply?.body } : undefined, false, workspace);
      if (response.notification === 'retry') notify('邮件通知未发送，可在评论中重试', true);
      if (response.notification === 'unknown') notify('邮件投递结果未知，可在评论中重试确认', true);
      if (response.notification === 'expired') notify('邮件投递结果未知，重试期限已过', true);
      setReply(undefined); reload();
    } catch (failure) { notify((failure as Error).message, true); }
    finally { setBusy(false); }
  }
  async function more() {
    setBusy(true);
    try {
      const next = await api<ManagedComments>(`/comments?status=${status}&cursor=${encodeURIComponent(result!.nextCursor!)}`, 'GET', undefined, false, workspace);
      setResult(current => current && { comments: [...current.comments, ...next.comments], nextCursor: next.nextCursor });
    } catch (failure) { notify((failure as Error).message, true); }
    finally { setBusy(false); }
  }
  return <section>
    <Header title="评论" actions={<Button disabled={busy} onClick={reload}>刷新</Button>} />
    <div className="tabs" role="group" aria-label="评论筛选">
      {(['all', 'pending'] as const).map(value => <button key={value} aria-pressed={status === value} disabled={busy}
        onClick={() => { setStatus(value); setReply(undefined); }}>{value === 'all' ? '全部' : '待审核'}</button>)}
    </div>
    {error ? <p className="meta" role="status">{error}</p> : !result ? <p className="meta">正在读取</p> : !result.comments.length ? <p className="meta">暂无评论</p> :
      <ul className="rows managed-comments">{result.comments.map(comment => <li key={comment.id}>
        <div className="managed-comment">
          <Avatar comment={comment} />
          <div className="managed-comment-main">
            <div className="split"><div className="actions"><strong>{comment.name}</strong>{comment.status === 'pending' && <span className="meta">待审核</span>}
              {comment.isOwner && <span className="meta">站长</span>}</div><time className="meta">{new Date(comment.createdAt).toLocaleString('zh-CN')}</time></div>
            {comment.pageKey ? <a className="meta" href={(overview?.publication?.last?.url ?? '').replace(/\/$/, '') + comment.pageKey + '#comments'}
              target="_blank" rel="noreferrer">{comment.title}</a> : <span className="meta">{comment.title}</span>}
            <p>{comment.replyToName && <span className="meta">回复 {comment.replyToName} · </span>}{comment.body}</p>
            <div className="actions">
              {comment.notification === 'expired' && <span className="meta">邮件投递结果未知，重试期限已过</span>}
              {(comment.notification === 'retry' || comment.notification === 'unknown') &&
                <Button className="text-button" disabled={busy} onClick={() => void act(comment, 'retry')}>重试邮件通知</Button>}
              {comment.status === 'pending' && <Button className="text-button" disabled={busy} onClick={() => void act(comment, 'approve')}>通过</Button>}
              <Button className="text-button" disabled={busy || comment.status === 'pending'} onClick={() => setReply({ id: comment.id, body: '' })}>回复</Button>
              <Button className="text-button" disabled={busy} onClick={() => void act(comment, 'remove')}>删除</Button>
            </div>
            {reply?.id === comment.id && <div className="form-stack"><TextField label="回复" lines={3} value={reply.body} onChange={body => setReply({ id: comment.id, body })} />
              <div className="actions"><Button disabled={busy} onClick={() => setReply(undefined)}>取消</Button>
                <Button primary disabled={busy || !reply.body.trim()} onClick={() => void act(comment, 'reply')}>发送</Button></div></div>}
          </div>
        </div>
      </li>)}</ul>}
    {result?.nextCursor && <Button disabled={busy} onClick={() => void more()}>加载更多</Button>}
  </section>;
}
