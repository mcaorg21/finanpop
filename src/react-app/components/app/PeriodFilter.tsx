import { useEffect, useState } from "react"

import { Input } from "@/react-app/components/ui/input"
import { Label } from "@/react-app/components/ui/label"

const isoDay = /^\d{4}-\d{2}-\d{2}$/

/**
 * Datas "De" e "Até" dentro do mês que está na tela: abrem sempre com o mês inteiro (primeiro e último dia) e só deixam
 * escolher dias desse mês. `start`/`end` são os valores em uso; `onChange` recebe o novo par (o pai decide o que guardar).
 *
 * Os campos mantêm um rascunho próprio: o input de data do navegador devolve "" enquanto a data está incompleta,
 * e aplicar isso na hora apagaria o que a pessoa está digitando. Só vale quando a data está completa e dentro do mês;
 * ao sair do campo com algo incompleto, volta ao valor em uso.
 */
export function PeriodFilter({
  bounds,
  start,
  end,
  label = "Período",
  onChange,
}: {
  bounds: { start: string; end: string }
  start: string
  end: string
  label?: string
  onChange: (start: string, end: string) => void
}) {
  const [draft, setDraft] = useState({ start, end })
  useEffect(() => setDraft({ start, end }), [start, end])

  const custom = start !== bounds.start || end !== bounds.end
  const valid = (v: string) => isoDay.test(v) && v >= bounds.start && v <= bounds.end

  const changeStart = (v: string) => {
    setDraft((d) => ({ ...d, start: v }))
    // início depois do fim: o fim acompanha, em vez de deixar o filtro vazio
    if (valid(v)) onChange(v, v > end ? v : end)
  }
  const changeEnd = (v: string) => {
    setDraft((d) => ({ ...d, end: v }))
    if (valid(v)) onChange(v < start ? v : start, v)
  }
  const restore = () => setDraft({ start, end })

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label>{label}</Label>
        {custom && (
          <button
            type="button"
            className="text-xs font-medium text-primary hover:underline"
            onClick={() => onChange(bounds.start, bounds.end)}
          >
            Mês inteiro
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <Label htmlFor="period-start" className="text-xs text-muted-foreground">De</Label>
          <Input
            id="period-start"
            type="date"
            className="h-9 md:h-8"
            value={draft.start}
            min={bounds.start}
            max={bounds.end}
            onChange={(e) => changeStart(e.target.value)}
            onBlur={restore}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="period-end" className="text-xs text-muted-foreground">Até</Label>
          <Input
            id="period-end"
            type="date"
            className="h-9 md:h-8"
            value={draft.end}
            min={bounds.start}
            max={bounds.end}
            onChange={(e) => changeEnd(e.target.value)}
            onBlur={restore}
          />
        </div>
      </div>
    </div>
  )
}
