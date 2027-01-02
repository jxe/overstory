# All lists

```view
from games/schema.beetle import NewList, ListCard, List

// The newest first, so one just made is at the top.
<Column>
  <NewList g={null} />
  <Row>
    <ListCard l={l} />                            | each l in List, sort by l.created desc, l.name
    <Text style="secondary">No lists yet.</Text>  | else
  </Row>
</Column>
```
