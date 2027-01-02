# Games

[All games](all-games.md)
[All lists](all-lists.md)
[Authors](authors.md)
[Everything as a table](games)

```view
from games/schema.beetle import NewList, ListCard, GameCard, Game, List

<NewList g={null} />
```

## Popular lists

```view
<Row>
  <ListCard l={l}
    for={l in List}
    orderBy={count(l.likes) desc, l.name}
    limit={12}
  />
</Row>
```

## Popular games

```view
<Row>
  <GameCard g={g}
    for={g in Game}
    orderBy={count(g.likes) desc, g.name}
    limit={12}
  />
</Row>
```
