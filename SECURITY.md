# Security

Decoyline handles copies of production databases. A leak of one real value is the worst bug it
can have, and we treat it that way.

## Report a leak or a vulnerability privately

Use GitHub's private reporting: on the repository page, open **Security**, then
**Report a vulnerability**. Only the maintainer sees the report. Please don't open a public issue,
pull request or discussion for it.

Useful to include:

- what you saw, and where: a copy, a log line, a metric, an API answer, a file, our own database;
- the PostgreSQL version and the column type involved;
- steps to see it again, **with invented data only**. Never send a real person's data, not even
  one value. Describe its shape instead ("a 16-digit number in a `jsonb` field").

You get an answer within 7 days. A confirmed leak gets a fix and a release first, then a public
advisory that credits you, unless you prefer not to be named.

## What counts

Any of these is a vulnerability:

- an original value in a copy, in a master, or anywhere outside the production database: logs,
  errors, metrics, our own database, the interface, an API answer, a temporary file;
- a column copied without a decision, or a masking failure that lets the original through;
- anything Decoyline does that writes to a source database;
- someone connecting to a copy before its leak check passed, or after it expired;
- a person reaching a source, a copy or an endpoint their role doesn't allow;
- a source password readable through the API, or the masking key reaching a copy.

## What Decoyline doesn't promise

A copy that passed the leak check means "No original value found" by that check. It doesn't make
data anonymous, and it is no proof of legal compliance. The check can't recognise personal data
that nobody marked and that has no familiar shape. Originals under 4 characters are masked but not
searched for, because they would match by chance; the report counts them. Treat every copy as
private. The README lists the other limits.

## Supported versions

Only the latest release gets security fixes.
