import type { Progress } from './api/messenger'

export function ProgressRow({ item, cancel }: { item: Progress; cancel: () => void }) {
  return <div className="progress-row">
    <div><div>{item.phase} · {Math.round(item.value * 100)}%</div>
      <progress aria-label={item.phase} max={1} value={item.value} /></div>
    <button aria-label={`Отменить: ${item.phase}`} onClick={cancel}>Отмена</button>
  </div>
}
