Feature: A microphone on every free-text box
  Each free-text box has voice-kit's hold-to-talk microphone beside it. The words appear in the box as he speaks,
  added after what it held, and only the box's own Save or Send saves or sends them.

  Scenario Outline: Each free-text box has a microphone
    Given a phone with speech support
    When the <screen> is open
    Then there is a "Hold to talk: <box>" microphone beside the <box> box

    Examples:
      | screen                  | box        |
      | reply to a budget idea  | Your reply |
      | tutor's panel on a form | Your answer |
      | store form              | Store Name |
      | store form              | City       |
      | store form              | Notes      |
      | Sort sheet              | Memo       |
      | item form               | Name       |
      | item form               | Category   |
      | Identify Item           | Name       |
      | Identify Item           | Category   |
      | Settings, Family cards  | Whose card |

  Scenario Outline: A box that is not free text has no microphone
    Given a phone with speech support
    Then the <box> box has no microphone

    Examples:
      | box                                 |
      | price, weight, budget and amounts   |
      | barcode or PLU                      |
      | searches and filters                |
      | files and checkboxes                |
      | YNAB token, backend URL             |
      | card's last four                    |
      | 12 words                            |

  Scenario: The words appear while he speaks, after what the box already holds
    Given the reply box holds "Yes,"
    When he holds the microphone and speaks
    Then the words appear in the box after "Yes," while he is still holding
    And nothing is sent

  Scenario: Only the box's own button saves or sends
    Given he has dictated into the store's Notes
    Then the store is not saved
    When he taps "Save"
    Then the store is saved with the dictated notes

  Scenario: The box's limit holds
    Given the reply box holds 997 characters
    When he speaks
    Then the box holds no more than 1000 characters

  Scenario: The microphone is not allowed
    Given the phone refuses the microphone
    When he holds the microphone
    Then it says beside the box how to allow it
    And the box keeps its words

  Scenario: A phone with no speech support
    Given a phone whose browser cannot turn speech into text
    Then no box has a microphone
    And each box types and saves as before
