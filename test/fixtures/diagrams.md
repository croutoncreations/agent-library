# Synthetic diagram shapes

Intro paragraph before the first diagram.

```mermaid
flowchart LR
  accTitle: Request path
  subgraph Clients
    WEB["Web app"]
    CLI["Command line"]
  end
  subgraph Edge["Edge platform"]
    API["Core API"]
    DB[("Database")]
  end
  WEB -->|"REST"| API
  CLI -->|"REST"| API
  API <--> DB
```

A sequence diagram:

```mermaid
sequenceDiagram
  participant A as Reader
  participant B as Library
  A->>B: Open document
  B-->>A: Rendered preview
  Note over A,B: Diagrams draw in the browser
```

A broken one keeps its source:

```mermaid
flowchart LR
  A -->
```

Hostile labels stay text:

```mermaid
flowchart LR
  X["<img src=x onerror=alert(1)> <script>alert(2)</script>"] --> Y
  click X "javascript:alert(3)"
  click Y href "https://example.invalid/"
```

Ordinary code is unchanged:

```js
const x = 1;
```
