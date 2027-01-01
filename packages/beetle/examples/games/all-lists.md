# All lists

```view
from games/schema.beetle import NewList, ListCard, List

// The newest first, so one just made is at the top.
<Column>
  <NewList g={null} />
  <Row>
    <ListCard l={l}
      for={l in List}
      orderBy={l.created desc, l.name}
      else={<Text style="secondary">No lists yet.</Text>}
    />
  </Row>
</Column>
```
