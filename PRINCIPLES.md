# ForgeAX Engine principles

[简体中文](PRINCIPLES.zh-CN.md) · [Value](#value) · [Creative freedom](#freedom) · [Investment](#investment) · [Feedback](#feedback) · [Choices](#choice)

**When an AI can write a custom implementation for every game, why build an engine?**

Give the same creator and the same AI the same amount of time. Pick a target device. Can they make a 3D game with ForgeAX that they could not otherwise make? After the first playtest, when the creator wants to rethink a central idea, will they still choose it?

Those two questions set our direction. **Raise the ceiling for what people can make. Preserve their freedom to change their minds.**

<a id="value"></a>
## As code gets cheaper

Imagine an adventure at sea. At first the waves just have to look good. After a playtest the designer has an idea.

> Let players freeze a wave into a bridge at its peak, run up the crest and jump onto a ship. The ice starts cracking underfoot. Waiting a little longer to jump should feel thrilling.

An AI could write one function for the surface of the sea. The renderer, the boat and the player’s feet could all sample it. If adopting an engine means maintaining three seas in the ocean, rigid body and character systems and then keeping them in sync, take the function. Each system could be excellent in isolation.

When implementation is expensive, a ready-made behavior can save many projects the cost of building it. As that cost falls, the price of integration starts to dominate. Each preset can introduce another concept to learn, another copy of state to synchronize or another constraint a designer cannot get around. Steps that compensate for one generation of models can weigh down the next.

We plan for AI to keep improving. It can choose libraries, read source, change algorithms, write its own tools and even replace parts of an engine. **Every investment competes with an AI free to choose the best tools for the job.**

Cheaper code still leaves a phone with a limited time per frame, a limit on the quality it can sustain as it heats up, and a designer with time for only so many playtests. Saving half a day of programming helps the creator once. Fitting another layer of sea spray into every frame on the same phone benefits every player. As the number of playable variations grows, so does the value of a playtest that helps the designer choose among them.

Better models also let an engine team take on harder problems. In the time it once took to build one version, we might try ten representations of a wave. Which stays stable under rapid motion? On which devices does it pay off? At what error does a player miss a step? Give the next game a working implementation, scenes it can use for comparison and a clear account of the limits. It can start where we left off.

**A technique can hold its value when proving a fresh implementation would still be expensive. It can gain value when each game uncovers limits, counterexamples and improvements that benefit other games.** If each project merely leaves another switch for the next one to learn, what grows is the burden.

<a id="freedom"></a>
## Leave each game free to make its own decisions

People decide what the game should feel like, play it and make the call. **AI agents are the engine’s primary users.** They choose tools, write code, observe results and try another approach. The engine puts hard-won, thoroughly tested techniques within reach.

The shape of the wave, when it freezes and whether a player can still push off after the ice cracks belong to this game. Another game at sea might want the opposite answers. Expressing those differences in project code can be much simpler than inventing a configuration language for all possible oceans.

Once the game supplies a new surface, will shadows follow it? Is motion across the instant of freezing correct? Which instant does a physics query sample? If the phone can only afford a coarse collision surface, how far is it from the ice players see underfoot? **If changing the shape of a wave means solving all these problems again, the engine is getting in the way.**

A good default earns its place on the first run. A project changing one decision should be able to supply just the data or algorithm it wants to change. A project taking full control should still be able to use individual queries, resources or drawing operations. A game that chooses just one of them is a successful use of ForgeAX.

Freedom depends on clear boundaries. The game chooses when to freeze the wave. The engine must say which update took effect, who still uses the old resources and what stays on screen if an update fails. Adding a callback to every function would hand those responsibilities back to every game. Find the actual decision a creator needs to change and open it up.

**Reliability determines what a project can entrust to the engine.** If building the new surface fails, the game might keep the last valid version or explicitly reject the freeze. The worst outcome is ice that looks safe to walk on while the physics world knows nothing about it. Every responsibility we take on includes detecting failures like this, explaining them and verifying recovery.

<a id="investment"></a>
## Six ways to raise the ceiling for a single game

ForgeAX focuses exclusively on 3D games. We invest in problems that are hard for one project to solve well over and over. A technique that makes a new experience possible deserves exploration even when only one game needs it. Making it a default for everyone calls for stronger evidence.

| Direction | What we want to get better at over time | A test on the ice bridge |
|:--|:--|:--|
| **Visual quality** | Give games control over lighting, materials and motion while keeping the image coherent | With an ink wash style, do the wave’s outline, reflection and cast shadow still move together? |
| **Performance** | Fit more change into the same frame at equal quality, controlling slow frames, peak memory and sustained cost | When a whole field of spray freezes, can players still jump at the intended instant? |
| **Assets** | Quickly try, update, trace and release content whether imported, generated or edited during play | Can a designer change one crack, keep the rest of the geometry and materials and recover the previous version if the edit fails? |
| **Physics** | Provide dependable spatial queries, contacts and simulation with explicit agreements on scale, pose and time across physics and rendering | Can the game write its own sliding and jumping rules and still use contacts on a moving surface? |
| **Cross-platform delivery** | Preserve the creative intent across devices and understand actual capabilities, costs, fallbacks and recovery | With less spray on a phone, is the warning that the ice is cracking still legible? Can the player resume after switching apps? |
| **View** | Let people inspect, point to and compare what ran, so an agent can locate exactly what they meant | When a player says “there was nothing under my feet,” can they point to that frame and piece of ice and then try the change? |

For every 100 units of new engineering effort, our current recommendation is **30** for visual quality, **25** for performance, **15** for assets, **10** for physics, **10** for cross-platform delivery and **10** for View. The first two get more than half together because even the most beautiful wave fails the player if the game stalls at takeoff. Adjust the mix as games reveal different constraints. Each area owns its reliability, customization and verification.

Physics can use a mature solver. Much of the work worth doing lies where the solver meets a real game. A frame may interpolate between two simulation steps. Collision may use a simpler shape. A project should know what it queried and where the error lies. It should also be free to use queries alone and write all its own motion.

3D games still need interfaces, textures and screen-space operations. We do not build a separate 2D game stack. Multiplayer games differ widely in latency, fairness and state ownership. Projects choose their protocols, services and synchronization policies. We currently allocate no dedicated investment to a general multiplayer framework or game server.

Adoption has a cost too. Installing, copying, mounting, repairing and verifying agent skills should be automatic. Development tools and unused capabilities should add no loading time or per-frame work for players.

<a id="feedback"></a>
## How one playtest can help the next game

“There was nothing under my feet” could mean three things. The ice was visible but collision was one step behind. Both were correct but the player missed the warning that the ice was cracking. Or the warning was clear and the player simply wanted another fraction of a second to jump.

The first calls for evidence of what the engine delivered. The second calls for a look at what the player saw. The third calls for another playable version. Replaying the same sequence of inputs perfectly cannot tell us which version a player prefers.

An AI can write automation, level checks and save restoration for this particular game. The engine should expose the facts it has direct access to during execution. Which simulation step produced the contact? Which geometry revision did the player see? Which rendering path actually ran on the device? When the evidence is incomplete, say what is still known. An old screenshot cannot establish that an object with the same number today is the same object.

**View gives people and agents a common point of reference.** A person can point to what they saw. An agent can bring back the change for comparison. With View closed, the project can still inspect the same facts and run its own checks. One gesture from the player should save a round of guessing.

Suppose a late collision result for an old surface overwrote the new one. Keep the fix, the smallest scene that reproduces that ordering and the results on affected devices. The next game can benefit even if it features an elevator. How long a jump should remain possible is for the designer to decide in the next playtest.

<a id="choice"></a>
## Earn the choice again with every generation of models

Before investing in a capability, ask how the strongest available AI would solve the same problem without ForgeAX. It can use a graphics API directly, a mature library, another engine or tools built for this game. When the answer could change our direction, compare the same playable sequence with the same time budget on the same target device.

Look at the first playable result. **What did the player gain?** Ask the creator to change a central decision. **How much of the work still holds up?** Look at games that never opted in. **What did they pay?** Count the costs of understanding the interface, integration, verification, execution, upgrades and removal for whoever actually bears them. Hours saved cannot make up for an idea abandoned to accommodate the engine.

If the advantage comes from one algorithm, make it usable on its own. If it comes from several systems working together, invest in the agreements between them that are hardest to uphold. If direct implementation suits the game better, leave it to the project. When a mature library or a newer model consistently delivers better results, migrate existing users and retire the implementation and its carrying costs.

The same judgment applies to the engine itself. If one day only one technique or tool is worth keeping, we should be willing to do it well and let the rest go.

**We want the next generation of AI to choose ForgeAX because it can do something for players that it could not do before.**
