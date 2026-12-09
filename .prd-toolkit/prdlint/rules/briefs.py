"""The seven brief rules: lint reads each brief file, briefs/<name>.md, through these alone (FR-365)."""
from .. import brief
from ..model import Prd
from ..registry import rule


def _of(name: str):
    def run(prd: Prd):
        return [f for f in brief.prd_findings(prd) if f.rule == name]
    return run


rule("brief-front-matter", description="Checks a brief's front matter: a YAML mapping between two --- lines with brief, title, requester, state, made-from and rev, a brief equal to the file name and naming an area or a change-set record of the PRD, and well-formed figures. Correct the key or figure the message names.")(_of("brief-front-matter"))
rule("brief-sections", description="Checks that a brief's level-2 sections are Why, What you'll see, How the numbers are decided, Questions for you, What it won't do, How you'll know it's right and What happens next, in that order, with Answers optional and last. Add, move or remove the section the message names.")(_of("brief-sections"))
rule("brief-claim-unmarked", description="Checks that each paragraph, list item and table row of What you'll see, How the numbers are decided and What it won't do ends with an ids marker naming the requirements it rests on. Add <!-- ids: … --> at its end.")(_of("brief-claim-unmarked"))
rule("brief-id-unknown", description="Checks that every ID a brief's ids or open question markers cite is a requirement or AC of a member PRD, not removed, and prefixed only with a member's name. Correct or remove the ID.")(_of("brief-id-unknown"))
rule("brief-figure", description="Checks that each figure carries its sql and an ISO 8601 as-of, and that every {{Fn}} reference names a figure. Add the missing key, or the figure the reference names.")(_of("brief-figure"))
rule("brief-question", description="Checks that each question of Questions for you is headed ### Q<n> <title>, once, and followed by an open or noticed q marker that cites what it needs. Correct the heading or the marker.")(_of("brief-question"))
rule("brief-pack-block", description="Checks that pack blocks are closed, never nested, name a member area and its pack, and that every SVG in the brief is self-contained. Close the block, correct its pack or area, or remove what the SVG loads.")(_of("brief-pack-block"))
