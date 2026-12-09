-- ONE-OFF (run in the Supabase SQL Editor): record how many units each buy
-- got. Source: Trading 212 order history (4 Aug 2026) and the BPI app.
--
--   Avantis Global Small Cap Value   4 Aug   €40.00   1.57666535
--   UBS Core MSCI World              4 Aug   €80.00   2.02649644
--   Xtrackers MSCI World Quality     4 Aug   €24.00   0.30368214
--   SPDR MSCI Emerging Markets       4 Aug   €16.00   0.18106921
--   BPI Universal (Fundo)           23 Aug  €250.00  18.038
--   BPI Dinâmico                    2017 buy         25.2617  (already recorded)
--
-- Only fills units that are still empty - never overwrites a value.

-- STEP 1 - look first (read-only): every buy of these six securities.
select s.name, t.id, t.date, t.type, t.amount, t.units, t.voided
from transactions t join securities s on s.id = t.security_id
where t.security_id in (
  '2d1f63d5-77b7-43c3-a440-272e23cf948e', 'b3f412d8-e7a4-4539-8888-1336a147444f',
  '0ff72fb6-7753-48a4-b84c-8f172aaab778', '7251cc9f-da7a-451d-b080-847ee8aa9a57',
  'b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '4bf58d69-b47b-4a02-8153-bde834e126ee')
order by s.name, t.date;

-- STEP 2 - fill the empty ones. Each security has ONE buy, so it matches on
-- security + type only; the amount check makes sure it is the right one.
begin;

update transactions t
set units = u.units
from (values
  ('2d1f63d5-77b7-43c3-a440-272e23cf948e'::uuid,  40.00, 1.57666535),
  ('b3f412d8-e7a4-4539-8888-1336a147444f'::uuid,  80.00, 2.02649644),
  ('0ff72fb6-7753-48a4-b84c-8f172aaab778'::uuid,  24.00, 0.30368214),
  ('7251cc9f-da7a-451d-b080-847ee8aa9a57'::uuid,  16.00, 0.18106921),
  ('b76f7b8c-13d5-41d8-8a87-35192b6f31f1'::uuid, 250.00, 18.038),
  ('4bf58d69-b47b-4a02-8153-bde834e126ee'::uuid,  null,  25.2617)
) as u(security_id, amount, units)
where t.security_id = u.security_id
  and t.type = 'buy'
  and not t.voided
  and t.units is null
  and (u.amount is null or t.amount = u.amount);

-- Check: units now present on every buy, and the price per unit it implies.
select s.name, t.date, t.amount, t.units, round(t.amount / nullif(t.units, 0), 4) as price_per_unit
from transactions t join securities s on s.id = t.security_id
where t.type = 'buy' and not t.voided
  and t.security_id in (
  '2d1f63d5-77b7-43c3-a440-272e23cf948e', 'b3f412d8-e7a4-4539-8888-1336a147444f',
  '0ff72fb6-7753-48a4-b84c-8f172aaab778', '7251cc9f-da7a-451d-b080-847ee8aa9a57',
  'b76f7b8c-13d5-41d8-8a87-35192b6f31f1', '4bf58d69-b47b-4a02-8153-bde834e126ee')
order by s.name, t.date;

commit;
