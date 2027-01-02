# All games

```view
from games/schema.beetle import GameCard, Game

// Search by name, pick a status, and sort.
view:
  state q = ""
  state status = "All"
  keep sortBy = "name"

  <Column>
    <Row>
      <TextField do={q = _} placeholder="Search" />
      <Picker do={status = _} options={["All", "Draft", "Playtested", "Polished"]}>Status</Picker>
      <Picker do={sortBy = _} options={["name", "likes"]}>Sort by</Picker>
    </Row>
    <Row>
      <GameCard g={g} />                              | each g in Game
                                                      |   where q = "" or lower(q) in lower(g.name),
                                                      |     status = "All" or g.status = status
                                                      |   sort by sortBy = "likes" ? count(g.likes) : 0 desc, g.name
      <Text style="secondary">No games match.</Text>  | else
    </Row>
  </Column>
```
