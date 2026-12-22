# Leak check

Made by `pnpm report:leak` on 2026-12-22. `leak:check` passed in 162 s.

`leak:check` runs the real api and worker against a source full of canaries: unique invented values in every column type, JSON, arrays, free text, comments, defaults and enum labels. It refreshes, makes copies, and kills the worker at 11 points of a refresh. Then it searches for every canary in the copies, the unfinished masters, the files of both PostgreSQL servers, the logs, our own database, the metrics of both processes and every answer of the endpoints that read. It also proves that the search can find something: it plants a value and expects to find it.

"No original value found" is what it can say. It doesn't make a copy anonymous, and a copy is still treated as private.

## At the reference size

The product's own leak check of one refresh of the invented 20 GB source (see [load.md](load.md)): **passed, no original value found**.

| | |
|---|---|
| Rows read | 19,671,598 |
| Values compared | 25,332,014 |
| Originals remembered as fingerprints | 10,377,913 |
| Originals searched for | 13,913,177 |
| Too short to search for | 682,379 |
| Too common to search for | 3,662,561 |
| Columns masked, kept, left out | 26, 32, 0 |

Findings: none.

What it can't see: This check looks for original values and familiar patterns. It can’t recognise personal data that nobody marked and that has no familiar shape. Treat copies as private.

## Its whole answer

```
leak:check

The search itself
  ok    finds all 162 canaries in the sample source
  ok    finds canaries in the files of the source

From the source to a copy
  ok    the api is ready, and its first admin is signed in
  ok    the worker read the source: 165 columns, all waiting for review, and 23 definitions
  ok    the worker planned a slice: 453 rows in 29 tables, the canary's included
  ok    the worker planned it with 154 masked columns
  ok    the worker released a master: 453 rows, 664 texts checked
  ok    a copy: no original value found
  ok    metrics of the worker: no original value found
  ok    files of the copies server, its transaction log included: no original value found
  ok    log of the migration command: no original value found
  ok    log of the worker: no original value found
  ok    report of the check: no original value found

A worker that is killed
  ok    connect, after 0 ms: left no master
  ok    choose, after 0 ms: left no master
  ok    structure, after 0 ms: left no master
  ok    create, after 0 ms: left no master
  ok    load, after 0 ms: left an unfinished master, closed and clean
  ok    load, after 40 ms: left an unfinished master, closed and clean
  ok    build, after 0 ms: left an unfinished master, closed and clean
  ok    build, after 60 ms: left an unfinished master, closed and clean
  ok    check, after 0 ms: left an unfinished master, closed and clean
  ok    check, after 40 ms: left an unfinished master, closed and clean
  ok    release, after 0 ms: left an unfinished master, closed and clean
  ok    a copy made after all crashes: no original value found
  ok    nothing is left of them: 2 masters, the last two
  ok    log of the last worker: no original value found
  ok    files of the copies server, its transaction log included: no original value found
  ok    log of our database server: no original value found
  ok    log of the copies server: no original value found
  ok    our database: no original value found
  ok    files of our database server, its transaction log included: no original value found
  ok    221 answers of the api: no original value found
  ok    metrics of the api: no original value found

The checks can fail
  ok    the product refuses a master with originals in a kept column
  ok    this search notices one column that isn’t masked, in a copy and in the files
  ok    this search notices a value planted in our database
  ok    this search notices that value in the answers of the api, and only that one
  ok    log of the api: no original value found

NOT COVERED by this result:
  --    canaries that can’t be told from chance: booleans, single characters, smallint
  --    other versions of PostgreSQL than 18: `pnpm test:integration:all` runs them
```
