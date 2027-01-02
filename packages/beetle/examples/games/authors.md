# Authors

```view
from games/schema.beetle import Avatar, Game

<Column>
  <Avatar person={a}
    for={a in Person}
    where={count(a.games) > 0}
    orderBy={a.name}
  />
</Column>
```
