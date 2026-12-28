<script>
  import { onMount, onDestroy } from 'svelte';
  import { gsap } from 'gsap';
  import { ScrollTrigger } from 'gsap/ScrollTrigger';

  gsap.registerPlugin(ScrollTrigger);

  export let children;
  export let once = true;
  export let delay = 0;
  export let duration = 0.7;
  export let y = 30;
  export let start = 'top 80%';
  export let className = 'reveal';

  let element;

  onMount(() => {
    if (!element) return;

    const tl = gsap.from(element, {
      opacity: 0,
      y: y,
      duration: duration,
      delay: delay,
      ease: 'power3.out',
      scrollTrigger: {
        trigger: element,
        start: start,
        toggleActions: once ? 'play none none none' : 'play reverse play reverse',
        once: once,
      },
    });

    return () => tl.kill();
  });
</script>

<div bind:this={element} class={className}>
  {@render children()}
</div>

<style>
  .reveal {
    opacity: 0;
    transform: translateY(var(--reveal-y, 30px));
  }
</style>
