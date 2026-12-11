import { Input } from "@/react-app/components/ui/input";
import { Label } from "@/react-app/components/ui/label";
import { Switch } from "@/react-app/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/react-app/components/ui/toggle-group";
import { addInterval, formatDate, type RepeatFrequency } from "@/react-app/lib/format";
import { REPEAT_MAX, repeatTimes } from "./types";

/**
 * "Repetir nos próximos N [meses | semanas]". O lançamento é criado agora e mais N cópias pendentes,
 * uma a cada mês (mesmo dia) ou a cada semana (de 7 em 7 dias, a partir da data do lançamento).
 */
export function RepeatField({
  enabled,
  onEnabledChange,
  quantity,
  onQuantityChange,
  unit,
  onUnitChange,
  date,
}: {
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  quantity: string;
  onQuantityChange: (quantity: string) => void;
  unit: RepeatFrequency;
  /** Quem chama também ajusta a quantidade quando ela passa do máximo da nova frequência. */
  onUnitChange: (unit: RepeatFrequency) => void;
  /** Data do lançamento (ISO), para mostrar onde a série termina. */
  date: string;
}) {
  const times = repeatTimes(quantity, unit);
  const last = enabled && date ? addInterval(date, unit, times) : null;

  return (
    <div className="space-y-2 rounded-lg border border-border p-3">
      <div className="flex flex-wrap items-center gap-3">
        <Switch id="tx-repeat" checked={enabled} onCheckedChange={onEnabledChange} />
        <Label htmlFor="tx-repeat" className="cursor-pointer">Repetir nos próximos</Label>
        <Input
          id="tx-repeat-qty"
          type="number"
          min={1}
          max={REPEAT_MAX[unit]}
          value={quantity}
          disabled={!enabled}
          onChange={(e) => onQuantityChange(e.target.value)}
          aria-label="Quantidade de repetições"
          className="w-20"
        />
        <ToggleGroup
          type="single"
          value={unit}
          disabled={!enabled}
          onValueChange={(v) => { if (v === "MONTHLY" || v === "WEEKLY") onUnitChange(v); }}
          aria-label="Repetir por"
        >
          <ToggleGroupItem value="MONTHLY">{times === 1 ? "Mês" : "Meses"}</ToggleGroupItem>
          <ToggleGroupItem value="WEEKLY">{times === 1 ? "Semana" : "Semanas"}</ToggleGroupItem>
        </ToggleGroup>
      </div>
      {last && (
        <p className="text-xs text-muted-foreground" data-testid="repeat-hint">
          Cria mais {times} {times === 1 ? "lançamento pendente" : "lançamentos pendentes"}, um por {unit === "WEEKLY" ? "semana" : "mês"}.
          {" "}O último cai em {formatDate(last)}.
        </p>
      )}
    </div>
  );
}
