# How fast the screens answer

Made by `pnpm screens:measure` (NFR-PERF-04: under 300 ms at the 95th percentile with 2,000 columns). An invented database of 100 tables with 2099 columns, half of them decided. One plan, one refresh and one copy exist. Everything runs on the development laptop: the browser, the api, the worker and the servers.

## Screens

From typing the address to the screen's own heading, with nothing left to load: the page, its script and every answer it asks for. Chromium, 20 times each after a first time that isn't counted.

| Screen | Median (ms) | 95th percentile (ms) |
|---|---|---|
| Copies | 100 | 132 |
| Columns | 352 | 430 |
| Slice | 102 | 132 |
| Proof | 99 | 108 |
| History | 77 | 96 |
| Database | 102 | 154 |

## What each screen asked for

In its last opening: the answers of the api, and when the first was asked and the last came, in ms from typing the address.

| Screen | Answers | Each, from start to end |
|---|---|---|
| Copies | 4 | `/v1/session` 42–66<br>`/v1/sources/:id/refreshes?limit=50` 76–81<br>`/v1/sources/:id/copies?limit=200` 76–86<br>`/v1/sources/:id` 76–106 |
| Columns | 14 | `/v1/session` 53–57<br>`/v1/sources/:id/columns?limit=200` 69–99<br>`/v1/sources/:id/tables?limit=200` 69–108<br>`/v1/sources/:id` 69–108<br>`/v1/sources/:id/columns?limit=200&after=:id` ×10 105–293 |
| Slice | 6 | `/v1/session` 42–51<br>`/v1/sources/:id/slice` 58–80<br>`/v1/sources/:id/links?limit=200` 59–80<br>`/v1/sources/:id/plans?limit=10` 59–80<br>`/v1/sources/:id/tables?limit=200` 59–87<br>`/v1/sources/:id` 58–97 |
| Proof | 6 | `/v1/session` 28–32<br>`/v1/sources/:id/refreshes?limit=50` 58–65<br>`/v1/refreshes/:id` 72–80<br>`/v1/sources/:id` 58–88<br>`/v1/refreshes/:id/check` 84–93<br>`/v1/sources/:id/copies?limit=200` 84–93 |
| History | 2 | `/v1/session` 30–34<br>`/v1/sources/:id/history?limit=50` 40–47 |
| Database | 5 | `/v1/session` 33–61<br>`/v1/sources/:id` 67–88<br>`/v1/settings` 96–98<br>`/v1/sources/:id/tokens` 96–105<br>`/v1/sources/:id/problems` 95–105 |

## Answers of the API

40 times each, one after another, from the same machine.

| Answer | Median (ms) | 95th percentile (ms) |
|---|---|---|
| session | 4 | 7 |
| sources | 22 | 24 |
| the source | 21 | 23 |
| tables | 10 | 12 |
| columns, 200 at a time | 18 | 22 |
| waiting columns | 15 | 21 |
| definitions | 4 | 5 |
| problems | 6 | 7 |
| slice | 5 | 6 |
| links | 7 | 9 |
| plans | 7 | 8 |
| a plan | 6 | 8 |
| refreshes | 4 | 6 |
| a refresh | 6 | 7 |
| its leak check | 4 | 5 |
| copies | 5 | 6 |
| a copy | 5 | 13 |
| history | 9 | 10 |
| people | 4 | 5 |

## How far to trust this

- One person, one database, nothing else running on the api. Many people at once weren't measured.
- The browser and the servers share one laptop, so the times include that.
- The Columns screen needs every column before it can group them. An answer holds at most 200 (the api contract), so it asks 11 times, one after another, each after the one before came back.
- Each answer is checked against its contract before it leaves the api, so that no field outside it can escape. That takes part of each answer's time, on purpose.
