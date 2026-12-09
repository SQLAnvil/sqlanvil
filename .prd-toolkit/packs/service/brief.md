# Briefing a service area

A brief tells the person who asked for the change what they will get, in their words. For a service
area, the deliverable is behaviour someone can use: an endpoint that answers, a job that runs, an
event that arrives, a file that is written.

## What you'll see

- Describe each endpoint, job or event by what a user does with it and what comes back, never by its
  path, status code or schema name. "You send the order number and get its delivery date back", not
  "`GET /orders/{id}` returns 200 with `delivery_date`".
- A list of fields becomes a table with each field's plain name and what it means, taken from the
  PRD's lines and glossary.
- Errors become what the user sees and what they can do about it.

## Figures

- Only from a read-only query the PRD's Harness allows, against the environment it names.
- Aggregates only: a count, a total, a count per category. Never a value that identifies a customer,
  a person, an order or an address.
- Each figure is recorded with its label (what the page calls it), its query, its value and its
  as-of time. A figure from a test or
  development environment says so in its `source`.

## What it won't do

- Take it from the PRD's non-goals and the areas the change leaves alone.
