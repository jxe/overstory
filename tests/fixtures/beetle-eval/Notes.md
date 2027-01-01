# A page

```view
from drawing.beetle import Named
<Column><Text>{page.title}</Text><Text>{me.name}</Text></Column>
```

Some words, and a block that isn't one:

```
view Nope():
```

  ~~~ view
  import data/schema.beetle

  view(who: Person):
    <Text for={l in who.ownedLists}>{l.name}</Text>

  view Shared():
    <Named l="L1" on={null} />
  ~~~
