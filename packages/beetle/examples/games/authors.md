# Authors

```view
from games/schema.beetle import Avatar, GameCard, ListCard, Game, List

// Everyone with a game, or at `authors?person=…` one person's games and the lists those are on.
view(person: Person?):
  <Column spacing="large">
    <Column if={person = null}>
      <Avatar person={a}
        for={a in Person}
        where={count(a.games) > 0}
        orderBy={a.name}
      />
    </Column>

    <Column spacing="large" if={person != null}>
      <Text style="heading">{person.name}</Text>
      <Link to={person}>Profile</Link>
      <Row>
        <GameCard g={g}
          for={g in person.games}
          orderBy={g.name}
          else={<Text style="secondary">No games yet.</Text>}
        />
      </Row>
    </Column>

    <Column if={person != null, count(l in List where person in l.games.authors) > 0}>
      <Text style="heading">Lists featuring their games</Text>
      <Row>
        <ListCard l={l}
          for={l in List}
          where={person in l.games.authors}
          orderBy={l.name}
        />
      </Row>
    </Column>
  </Column>
```
