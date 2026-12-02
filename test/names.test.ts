import { describe, expect, it } from 'vitest';
import { compareNames } from '../src/names.js';

describe('names of people', () => {
  it('knows one person in Russian, Ukrainian and Latin spelling, with a short first name, in either order', () => {
    for (const [a, b] of [
      ['Оля Спренчан', 'Olha Sprenchan'], ['Ольга Спренчан', 'Спренчан Оля'], ['Ник Горячев', 'Nick Goriachev'], ['Дима Гнатюк', 'Dmytro Hnatiuk'],
      ['Артём Кудряшов', 'Artem Kudriashov'], ['Саша Гарбуз', 'Oleksandr Garbuz'], ['Анна Донченко', 'Anna Donchenko'], ['Полина Фролова', 'Polina Frolova'],
      ['Максим Пелишко', 'Maksym Pelishko'], ['Александр Иванов', 'Oleksandr Ivanov'], ['Роман Пастушенко', 'Roman Pastushenko'], ['Алекс Меданчук', 'Alex Medanchuk'],
    ]) expect([a, b, compareNames(a!, b!)]).toEqual([a, b, 'same']);
  });
  it('does not merge different people, and only hints when it is not sure', () => {
    expect(compareNames('Александр Гарбуз', 'Александр Иванов')).toBe('other');    // the first name alone says nothing
    expect(compareNames('Анна Донченко', 'Полина Фролова')).toBe('other');
    expect(compareNames('Анна Донченко', 'Олег Донченко')).toBe('similar');         // one surname, another person: a human looks
    expect(compareNames('Лео Вальденбек', 'Leo Waldenback')).toBe('similar');       // a spelling the rules do not cover
    expect(compareNames('Спренчан', 'Olha Sprenchan')).toBe('similar');             // a surname alone
    expect(compareNames('Оля', 'Olha Sprenchan')).toBe('other');
  });
});
