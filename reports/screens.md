# How fast the screens answer

Made by `pnpm screens:measure` (NFR-PERF-04: under 300 ms at the 95th percentile with 2,000 columns). An invented database of 100 tables with 2099 columns, half of them decided. One plan, one refresh and one copy exist. Everything runs on the development laptop: the browser, the api, the worker and the servers.

## Screens

From typing the address to the screen's own heading, with nothing left to load: the page, its script and every answer it asks for. Chromium, 20 times each after a first time that isn't counted.

| Screen | Median (ms) | 95th percentile (ms) |
|---|---|---|
| Copies | 98 | 119 |
| Columns | 211 | 227 |
| Slice | 99 | 118 |
| Proof | 84 | 100 |
| History | 77 | 92 |
| Database | 103 | 133 |

## What each screen asked for

In its last opening: the answers of the api, and when the first was asked and the last came, in ms from typing the address.

| Screen | Answers | Each, from start to end |
|---|---|---|
| Copies | 4 | `/v1/session` 49–68<br>`/v1/sources/:id/refreshes?limit=50` 75–79<br>`/v1/sources/:id/copies?limit=200` 76–81<br>`/v1/sources/:id` 75–97 |
| Columns | 6 | `/v1/session` 39–53<br>`/v1/sources/:id/columns?limit=1000` 61–98<br>`/v1/sources/:id/tables?limit=200` 60–109<br>`/v1/sources/:id` 60–109<br>`/v1/sources/:id/columns?limit=1000&after=:id` ×2 109–168 |
| Slice | 5 | `/v1/session` 35–54<br>`/v1/sources/:id/slice` 66–78<br>`/v1/sources/:id/plans?limit=10` 66–78<br>`/v1/sources/:id/links?limit=200` 66–78<br>`/v1/sources/:id/tables?limit=200` 66–88 |
| Proof | 6 | `/v1/session` 32–36<br>`/v1/sources/:id/refreshes?limit=50` 54–58<br>`/v1/refreshes/:id` 63–69<br>`/v1/sources/:id/copies?limit=200` 73–78<br>`/v1/refreshes/:id/check` 73–78<br>`/v1/sources/:id` 54–81 |
| History | 2 | `/v1/session` 31–35<br>`/v1/sources/:id/history?limit=50` 49–56 |
| Database | 5 | `/v1/session` 42–67<br>`/v1/sources/:id` 75–98<br>`/v1/settings` 107–110<br>`/v1/sources/:id/tokens` 107–112<br>`/v1/sources/:id/problems` 107–112 |

## Answers of the API

40 times each, one after another, from the same machine.

| Answer | Median (ms) | 95th percentile (ms) |
|---|---|---|
| session | 5 | 7 |
| sources | 24 | 26 |
| the source | 22 | 24 |
| tables | 10 | 12 |
| columns, 200 at a time | 17 | 21 |
| waiting columns | 15 | 19 |
| definitions | 4 | 5 |
| problems | 6 | 7 |
| slice | 3 | 5 |
| links | 6 | 9 |
| plans | 6 | 8 |
| a plan | 6 | 8 |
| refreshes | 4 | 6 |
| a refresh | 5 | 7 |
| its leak check | 3 | 4 |
| copies | 4 | 5 |
| a copy | 4 | 4 |
| history | 8 | 10 |
| people | 3 | 5 |

## How far to trust this

- One person, one database, nothing else running on the api. Many people at once weren't measured.
- The browser and the servers share one laptop, so the times include that.
- The Columns screen needs every column before it can group them. An answer holds at most 1,000 of them (ADR-028), so it asks 3 times, one after another, and then draws all 2099.
- Each answer is checked against its contract before it leaves the api, so that no field outside it can escape. That takes part of each answer's time, on purpose.
