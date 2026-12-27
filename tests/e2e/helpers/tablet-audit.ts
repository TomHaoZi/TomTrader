import type { Page } from '@playwright/test';

/**
 * Measuring a rendered page the way a finger meets it.
 *
 * Shared by the tablet audit and the populated-state audit so both apply the
 * same rule: every form control and ARIA widget has a box at least 24 px on
 * its smaller side. Inline text links are left out on purpose — a sentence is
 * not a button — and a checkbox inside a label is measured through its label,
 * which is the real target.
 */

export interface Offender {
  tag: string;
  label: string;
  className: string;
  width: number;
  height: number;
  testid: string | null;
}

export async function smallControls(page: Page): Promise<Offender[]> {
  return page.evaluate(() => {
    const selector = 'button, [role="radio"], [role="button"], [role="tab"], [role="switch"], [role="menuitem"], input:not([type="hidden"]), select, textarea';
    const visible = (el: Element): boolean => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    const offenders: Offender[] = [];
    for (const el of document.querySelectorAll(selector)) {
      // A heatmap tile is as large as its weight makes it; small tiles answer
      // a first tap with detail and open on the second, which is their own
      // test. They are data, not controls with a size to design.
      if (el.closest('[data-heatmap-tile]')) continue;
      if (!visible(el)) continue;
      // A checkbox inside a label is hit through the label, so the label is
      // the real target.
      const target = el.matches('input[type="checkbox"], input[type="radio"]') ? el.closest('label') ?? el : el;
      const rect = target.getBoundingClientRect();
      if (Math.min(rect.width, rect.height) >= 24) continue;
      offenders.push({
        tag: el.tagName.toLowerCase(),
        label: (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim().slice(0, 40),
        className: (el.getAttribute('class') ?? '').slice(0, 80),
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
        testid: el.getAttribute('data-testid'),
      });
    }
    return offenders;
  });
}

export async function overflowOf(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}
