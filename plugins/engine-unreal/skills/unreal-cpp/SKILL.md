---
name: unreal-cpp
description: Write or fix Unreal Engine 5 C++. Covers reflection macros, garbage collection, modules, Enhanced Input, and how C++ and Blueprints share work.
version: 1.0.0
engine: unreal
engineVersions: ">=5.1 <6"
tags: [cpp, gameplay, blueprint]
sources:
  - title: Programming with C++ in Unreal Engine
    url: https://dev.epicgames.com/documentation/unreal-engine/programming-with-cplusplus-in-unreal-engine
  - title: Epic C++ coding standard
    url: https://dev.epicgames.com/documentation/unreal-engine/epic-cplusplus-coding-standard-for-unreal-engine
  - title: Enhanced Input
    url: https://dev.epicgames.com/documentation/unreal-engine/enhanced-input-in-unreal-engine
symbols:
  - ACharacter
  - AActor
  - UStaticMeshComponent
  - UCharacterMovementComponent
---

# C++ in Unreal Engine 5

Compile with `engine_script_validate` after each change. Read the first error first, because later ones often follow from it. Look up classes with `engine_api_lookup`: it searches the headers of the installed version and gives the file to include.

## Rules that the compiler does not explain well

- `#include "MyActor.generated.h"` must be the last include of a header with `UCLASS`, `USTRUCT` or `UENUM`.
- `GENERATED_BODY()` is the first line of the class body.
- An unresolved external symbol for an engine class means that its module is missing from `PublicDependencyModuleNames` in `<Module>.Build.cs`. The path of the header shows the module: `Engine/Source/Runtime/<Module>/`.
- Hold every pointer to a UObject in a `UPROPERTY()`, with `TObjectPtr<T>` in headers. Without it, the garbage collector can free the object.
- Create components in the constructor with `CreateDefaultSubobject`. Create objects later with `NewObject`, and actors with `GetWorld()->SpawnActor`.
- Never read other actors in a constructor. The constructor also runs for the class default object, so use `BeginPlay`.
- Call `Super::BeginPlay()`, `Super::Tick(DeltaTime)` and other overridden parents.
- Set `PrimaryActorTick.bCanEverTick = false` unless the actor needs a tick.

## Work split

Common cannot edit Blueprint graphs, because they are binary. So put the logic in C++ classes, and expose what the user should tune:

```cpp
UPROPERTY(EditAnywhere, BlueprintReadWrite, Category = "Movement", meta = (ClampMin = "0"))
float DashSpeed = 1800.f;

UFUNCTION(BlueprintCallable, Category = "Movement")
void Dash();

UFUNCTION(BlueprintImplementableEvent, Category = "Movement")
void OnDashed();
```

The user can derive a Blueprint from the class for meshes, sounds and effects.

## Input

Use Enhanced Input. The old `BindAxis` with project axis mappings is deprecated.

```cpp
if (auto* Input = Cast<UEnhancedInputComponent>(PlayerInputComponent))
{
	Input->BindAction(MoveAction, ETriggerEvent::Triggered, this, &AHero::Move);
}
```

`UInputAction` and `UInputMappingContext` are assets. Create them with editor Python through `engine_script_exec`.

## While the editor is open

Header changes and constructor changes need the editor to be closed for a build. If the linker says that a DLL is locked, ask the user to close the editor.
