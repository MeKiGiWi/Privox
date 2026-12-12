import { useEffect, useRef, useState } from 'react'
 import { type Chat } from './api/http'
import { type Messenger } from './api/messenger'
import { type Message } from './application/model'
import { ProgressRow } from './ProgressRow'

const images = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp']
type SavePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>

function Attachment({ message, report }: { message: Message; report: (error: unknown) => void }) {
  const [url, setUrl] = useState('')
  const [badImage, setBadImage] = useState(false)
  const savePicker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker
  const { file, fileBytes, mime } = message
  useEffect(() => {
    const type = images.includes(mime) ? mime : 'application/octet-stream'
    const blob = fileBytes ? new Blob([fileBytes], { type }) : file?.slice(0, undefined, type)
    if (!blob) return
    const value = URL.createObjectURL(blob)
    setUrl(value)
    return () => URL.revokeObjectURL(value)
  }, [file, fileBytes, mime])
  async function saveAs() {
    const data = fileBytes ?? file
    if (!data || !savePicker) return
    try {
      const handle = await savePicker.call(window, { suggestedName: message.name || 'file' })
      const writer = await handle.createWritable()
      try { await writer.write(data); await writer.close() }
      catch (error) { await writer.abort().catch(() => {}); throw error }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) report(error)
    }
  }

  return <>
    {url && images.includes(message.mime) && !badImage && <img className="attachment" src={url} alt={message.name} onError={() => setBadImage(true)} />}
    <div className="actions">
      <a className="download" href={url || undefined} download={message.name || 'file'}>Скачать {message.name || 'файл'}</a>
      {savePicker && <button type="button" onClick={() => void saveAs()}>Сохранить как…</button>}
    </div>
  </>
}

export function Conversation({ chat, client, user, report }: {
  chat: Chat; client: Messenger; user: number; report: (error: unknown) => void;
}) {
  const [history, setHistory] = useState<Message[]>([])
  const [text, setText] = useState('')
  const [file, setFile] = useState<File>()
  const [reading, setReading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const sending = reading
  const snapshot = client.snapshot
  const isTransferActive = (id: string) => snapshot.progress.some(item => item.id === id)

  useEffect(() => {
    const subscription = client.watchHistory(chat.id).subscribe({ next: setHistory, error: report })
    return () => subscription.unsubscribe()
  }, [chat.id, client, report])
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight }, [history.length])

  const send = async () => {
    if (sending || (!file && !text.trim())) return
    setReading(true)
    try {
      await client.enqueue(chat, text, file)
      setText(''); setFile(undefined)
      if (fileInput.current) fileInput.current.value = ''
    } catch (error) { report(error) }
    finally { setReading(false) }
  }

  return <>
    <div className="messages" aria-label="История сообщений" ref={scroll}>
      {!history.length && <p className="muted empty-history">История пока пуста</p>}
      {history.map(message => <article key={message.id} className={message.from === user ? 'message own' : 'message'}>
        {message.kind === 'text' ? <p className="message-text">{message.text}</p> : message.pending ? <p>{message.name}</p> : <Attachment message={message} report={report} />}
        {message.pending && message.sendError && !isTransferActive(message.id) &&
          <small className="send-error">{message.sendError}</small>}
        {message.pending && <small className="queued">
          {client.pendingStatus(chat, message)}
          {message.sendError && !isTransferActive(message.id) &&
            <button type="button" onClick={() => void client.retry(chat, message).catch(report)}>Повторить</button>}
          {!isTransferActive(message.id) && <button type="button" onClick={() => client.abort(message.id)}>Отменить</button>}
        </small>}
        {message.stored && <small className="queued">Принято сервером</small>}
        <time dateTime={new Date(message.time).toISOString()}>{new Date(message.time).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' })}</time>
      </article>)}
    </div>
    <div className="transfers">{snapshot.progress.filter(item => item.chat === chat.id).map(item => <ProgressRow
      key={item.id} item={item} cancel={() => client.abort(item.id)} />)}</div>
    <form className="compose" onSubmit={event => { event.preventDefault(); void send() }}>
      {file && <div className="picked"><span>{file.name}</span><button type="button" disabled={sending} onClick={() => {
        setFile(undefined); if (fileInput.current) fileInput.current.value = ''
      }}>Убрать файл</button></div>}
      <textarea aria-label="Сообщение" placeholder="Написать сообщение" rows={1} value={text} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault(); void send()
          }
        }}
        disabled={sending || !!file} onChange={e => setText(e.target.value)} />
      <div className="actions">
        <input ref={fileInput} hidden disabled={sending} type="file"
          onChange={e => setFile(e.target.files?.[0])} />
        <button type="button" disabled={sending} onClick={() => fileInput.current?.click()}>Прикрепить файл</button>
        <button className="primary" disabled={sending || (!file && !text.trim())}>Отправить</button>
      </div>
    </form>
  </>
}
