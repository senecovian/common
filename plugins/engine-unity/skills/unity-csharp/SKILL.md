---
name: unity-csharp
description: Write or fix C# for Unity. Covers the component life cycle, physics, input, assemblies, performance and names that changed in Unity 6.
version: 1.0.0
engine: unity
engineVersions: ">=2021.3"
tags: [csharp, scripting, physics]
sources:
  - title: Unity scripting reference
    url: https://docs.unity3d.com/ScriptReference/
  - title: Order of execution for event functions
    url: https://docs.unity3d.com/Manual/ExecutionOrder.html
  - title: Upgrade to Unity 6
    url: https://docs.unity3d.com/6000.0/Documentation/Manual/UpgradeGuideUnity6.html
symbols:
  - Rigidbody.AddForce
  - Rigidbody.MovePosition
  - Component.TryGetComponent
  - Object.Instantiate
  - SceneManager.LoadSceneAsync
  - Time.fixedDeltaTime
  - CharacterController.Move
---

# C# in Unity

Look up names with `engine_api_lookup` before you use them, and run `engine_script_validate` after each edit. The lookup reads the installed version.

## Changed names

| Before Unity 6 | Unity 6 |
|---|---|
| `Rigidbody.velocity` | `Rigidbody.linearVelocity` |
| `Rigidbody.drag`, `angularDrag` | `linearDamping`, `angularDamping` |
| `FindObjectOfType<T>()` | `FindFirstObjectByType<T>()` or the faster `FindAnyObjectByType<T>()` |
| `FindObjectsOfType<T>()` | `FindObjectsByType<T>(FindObjectsSortMode.None)` |

## Structure

- The file name and the MonoBehaviour class name must match, or the component cannot be attached.
- Expose tuning values with `[SerializeField] private float speed = 5f;` so the user can change them in the Inspector.
- Read your own components in `Awake`, and other objects in `Start`. The order of `Awake` between objects is not defined.
- Subscribe in `OnEnable` and unsubscribe in `OnDisable`.
- Put shared data in a `ScriptableObject`.
- Code that uses `UnityEditor` belongs in a folder named `Editor`, or a build fails.

## Physics

- Read input in `Update`. Move rigidbodies in `FixedUpdate`.
- Never move a rigidbody through its `Transform`. Use forces, `linearVelocity` or `MovePosition`.
- `OnCollisionEnter` needs a rigidbody on at least one side. `OnTriggerEnter` also needs `isTrigger` on one collider.
- 2D and 3D physics do not see each other. `Rigidbody2D` needs `Collider2D` and `OnCollisionEnter2D`.

## Input

Check `packages` in `engine_project_inspect`. With `com.unity.inputsystem`, use `Keyboard.current` or `.inputactions` assets. The old `UnityEngine.Input` class throws errors when only the new system is active, and Common can only send input through the new one.

## Mistakes to avoid

- `?.` and `??` on Unity objects: they skip Unity's check for destroyed objects. Write `if (target != null)`.
- `GetComponent`, `Camera.main`, LINQ or string building in `Update` of many objects. Cache the results.
- Editing `.meta` files or moving assets without them. References break without an error.
