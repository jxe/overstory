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
  <ListCard l={l} />  | each l in List, sort by count(l.likes) desc, l.name, limit 12
</Row>
```

## Popular games

```view
<Row>
  <GameCard g={g} />  | each g in Game, sort by count(g.likes) desc, g.name, limit 12
</Row>
```
