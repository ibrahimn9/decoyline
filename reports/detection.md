# How well personal data is recognised

Made by `node reports/detection.ts`. 500 invented columns, 200 invented values each, in four languages. Some have good names, some have old abbreviations, some have names that say nothing.

| | Columns | Keep suggested for personal data | Found | Right when it says personal | Right kind | Right when sure (70+) |
|---|---|---|---|---|---|---|
| **All** | 500 | 0 | 97.2% (318 of 327) | 99.4% (318 of 320) | 97.2% (318 of 327) | 99.4% (350 of 352) |
| English | 127 | 0 | 96.4% (81 of 84) | 100.0% (81 of 81) | 96.4% (81 of 84) | 100.0% (90 of 90) |
| French | 124 | 0 | 97.5% (79 of 81) | 100.0% (79 of 79) | 97.5% (79 of 81) | 100.0% (88 of 88) |
| Spanish | 124 | 0 | 96.3% (78 of 81) | 98.7% (78 of 79) | 96.3% (78 of 81) | 98.8% (85 of 86) |
| German | 125 | 0 | 98.8% (80 of 81) | 98.8% (80 of 81) | 98.8% (80 of 81) | 98.9% (87 of 88) |

- **Keep suggested for personal data** is the only dangerous mistake, and even then a person decides. It also counts columns where we should say "please decide", such as religion or salary.
- **Found:** of the columns with a personal kind, those we call personal.
- A column that isn't recognised stays Needs review, so it is left out. It costs a person time. It doesn't leak.

## How far to trust this

**The numbers above are on the set the rules were improved with, so expect less on a real database.** On the first run, before anything was changed, the same set gave: found 86.9% (284 of 327), right when it says personal 99.6% (284 of 285), and Keep wrongly suggested for **13** columns. That first run is the fairer guide, but not an independent one: the same author wrote the rules and the set. No real database has been tried.

## Every column judged differently from a careful person

| Column | Language | Expected | Answer |
|---|---|---|---|
| `customers.contact` | English | email | can’t tell: 79 of 200 values look like email addresses |
| `payments.last4` | English | card | can’t tell: Nothing recognised |
| `patients.nhs_no` | English | identifier | can’t tell: 12 of 200 values look like card numbers |
| `patients.antecedents` | French | free_text | can’t tell: The name suggests sensitive data: please decide |
| `ancien.PREN` | French | name | can’t tell: Nothing recognised |
| `fournisseurs.note_qualite` | French | plain | can’t tell: Nothing recognised |
| `pacientes.num_historia` | Spanish | identifier | can’t tell: Nothing recognised |
| `pacientes.antecedentes` | Spanish | free_text | can’t tell: The name suggests sensitive data: please decide |
| `ajustes.clave` | Spanish | plain | secret: The name suggests passwords or keys; 148 of 200 values look like passwords or keys |
| `antiguo.APE1` | Spanish | name | can’t tell: Nothing recognised |
| `einstellungen.schluessel` | German | plain | secret: The name suggests passwords or keys; 153 of 200 values look like passwords or keys |
| `alt.VNAME` | German | name | can’t tell: Nothing recognised |
