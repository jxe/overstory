# Authors

```view
from games/schema.beetle import Avatar, Game

<Column>
  <Avatar person={a} />  | each a in Person where count(a.games) > 0, sort by a.name
</Column>
```
