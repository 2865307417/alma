package me.yetone.alma.agents

import me.yetone.alma.support.JsonValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentSwarmTest {
    private fun snap(json: String): SwarmSnap = (Swarm.decode(JsonValue.parse(json)) as SwarmReply.Full).snap

    private val base = """
    {"etag":"e1","total":5,
     "swarm":{"id":"s1","title":"","createdAt":"2026-11-25T10:00:00Z","done":null,"counts":{"working":1,"waiting":2}},
     "members":[
       {"name":"coordinator","role":"coordinator","state":"waiting"},
       {"name":"api","parent":"coordinator","state":"working","done":false},
       {"name":"api-h1","parent":"api","state":"blocked"},
       {"name":"web","parent":"coordinator","state":"waiting","done":true,"group":"app"},
       {"name":"old","parent":"coordinator","state":"killed"},
       {"name":"loose","state":"waiting"}
     ],
     "posts":[
       {"seq":2,"agent":"you","text":"hi","to":[]},
       {"seq":3,"agent":"coordinator","text":"@you one","to":["you"]},
       {"seq":4,"agent":"api","text":"@coordinator two","to":["coordinator"]},
       {"seq":5,"agent":"coordinator","text":"@you three","to":["you"],"channel":"ops"}
     ],
     "channels":["main",{"name":"ops"},{"name":"gone","archived":true}],
     "plan":{"goal":{"title":"Goal title","line":"A line"},"tasks":{"api":"Build it"},
       "threads":[{"id":"t1","title":"Server","tasks":["@API","api-h1"]},{"id":"t2","title":"App","tasks":["app"]}]}
    }
    """

    @Test fun decodesReplies() {
        assertEquals(SwarmReply.None, Swarm.decode(JsonValue.parse("""{"swarm":null}""")))
        assertEquals(SwarmReply.Unchanged, Swarm.decode(JsonValue.parse("""{"unchanged":true,"etag":"x"}""")))
        assertNull(Swarm.decode(JsonValue.parse("[1]")))
        val s = snap(base)
        assertEquals("s1", s.swarm.id)
        assertEquals(1, s.swarm.count("working"))
        assertEquals(6, s.members.size)
        assertEquals(listOf("main", "ops", "gone"), s.channels.map { it.name })
        assertTrue(s.channels[2].archived)
        assertEquals("ops", s.posts.last().channelName)
        assertEquals("main", s.posts.first().channelName)
        assertEquals("Goal title", s.title)
        assertEquals("Build it", s.plan?.tasks?.get("api"))
    }

    @Test fun lenientOnMissingFields() {
        val s = snap("""{"swarm":{"id":"x"},"members":[{"name":"a"},{"state":"working"}],"posts":[{"text":"no seq"},{"seq":1}]}""")
        assertEquals(1, s.members.size)
        assertEquals("waiting", s.members[0].state)
        assertEquals(1, s.posts.size)
        assertEquals("Swarm", s.title)
    }

    @Test fun workersAndNeedsYou() {
        val s = snap(base)
        assertEquals(listOf("api", "api-h1", "web", "loose"), s.workers.map { it.name })
        assertEquals(1, s.doneWorkers)
        assertEquals(2, s.mentions) // after the person's own post
        assertEquals(1, s.blocked)
    }

    @Test fun theServerSaysWhichQuestionsAreOpen() {
        fun asks(list: String) = snap(base.replace("\"done\":null,", "\"done\":null,\"asks\":$list,"))
        assertEquals(0, asks("[]").mentions) // named twice, both answered in the chat
        assertEquals(1, asks("[5]").mentions)
    }

    @Test fun tree() {
        val rows = Swarm.tree(snap(base)).map { it.first.name to it.second }
        assertEquals(
            listOf("coordinator" to 0, "api" to 1, "api-h1" to 2, "web" to 1, "loose" to 0, "old" to 0),
            rows,
        )
    }

    @Test fun sections() {
        val secs = Swarm.sections(snap(base))
        assertEquals(listOf("Server", "App", SwarmL.other), secs.map { it.title })
        assertEquals(listOf("api", "api-h1"), secs[0].members.map { it.name })
        assertEquals(listOf("web"), secs[1].members.map { it.name })
        assertEquals(listOf("loose"), secs[2].members.map { it.name })
    }

    @Test fun runs() {
        val r = Swarm.runs("[done] @you see #12 and @api-h1, mail a@b")
        assertEquals(
            listOf(
                Swarm.Tok.You to "@you", Swarm.Tok.Text to " see ", Swarm.Tok.Ref to "#12",
                Swarm.Tok.Text to " and ", Swarm.Tok.Mention to "@api-h1", Swarm.Tok.Text to ", mail a",
                Swarm.Tok.Mention to "@b",
            ),
            r,
        )
    }

    @Test fun arrivals() {
        val m = AgentSwarmModel("p")
        val s = snap(base)
        m.apply(s, now = 1_000)
        assertTrue(m.arrived.isEmpty())
        val more = s.copy(posts = s.posts + s.posts.last().copy(seq = 6))
        m.apply(more, now = 2_000)
        assertEquals(setOf(6), m.arrived.keys)
        m.apply(more, now = 6_000)
        assertTrue(m.arrived.isEmpty())
    }

    @Test fun edgesFromPosts() {
        val e = swarmEdges(snap(base).copy(edges = emptyList()), upTo = 4)
        assertEquals(listOf("coordinator>you:1", "api>coordinator:1"), e.map { "${it.from}>${it.to}:${it.count}" })
    }

    @Test fun layout() {
        val n = swarmLayout(snap(base), 400f, 400f)
        val c = n.first { it.name == "coordinator" }
        assertEquals(200f, c.x, 0.01f)
        assertTrue(n.any { it.name == Swarm.YOU })
        val h1 = n.first { it.name == "api-h1" }
        assertEquals(13f, h1.r, 0f)
        assertTrue(n.none { it.name == "old" })
    }
}
