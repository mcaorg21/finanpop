-- Migration 009: frequência das repetições (mensal ou semanal).
-- Valores: 'MONTHLY' | 'WEEKLY' (validados na API, como status e payment_method).
-- Idempotente e aditiva: NULL = mensal, que é o caso de todos os grupos criados até aqui
-- (parcelas e "repetir nos próximos meses"). Pode ser aplicada antes do deploy sem afetar o código anterior.

BEGIN;

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS group_frequency TEXT;

COMMIT;
